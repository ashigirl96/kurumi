import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { fakeUpstream } from '@kurumi/credential-gateway/testing'

import { tokens } from './cli-harness.ts'
import { exitCodes } from './exit-codes.ts'
import { placesOf } from './home.ts'
import {
  closeHarness,
  createInstance,
  dm,
  openHarness,
  serveHost,
  setupBase,
  stderrOf,
  until,
} from './host-test-kit.ts'
import { lockSupported } from './lock.ts'

let h: ReturnType<typeof openHarness>
beforeEach(() => void (h = openHarness()))
afterEach(closeHarness)

const gatewayRows = () => {
  const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>('select * from gateway_requests order by id').all()
  } finally {
    db.close()
  }
}

describe.skipIf(!lockSupported)('host with a Connection', () => {
  const secret = 'made-up-credential-value-for-tests'
  const queryValue = 'made-up-query-value-for-tests'
  const destination = 'api.example.test'

  test('a Connection assigned while the host runs puts its value on the Agent request from the next one, and an unassigned Agent gets nothing', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    const host = serveHost('dev', 'reply', {
      steps: [
        [
          {
            kind: 'http',
            url: `https://${destination}/v1/x?k=${queryValue}`,
            headers: { authorization: 'Bearer container-fake' },
            say: true,
          },
        ],
      ],
      upstreams: { [`${destination}:443`]: upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('the first reply', () => h.slack.posts.length === 1)
    expect(upstream.requests).toHaveLength(0)

    expect(
      (
        await h.run(
          ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
          [secret],
        )
      ).code,
    ).toBe(0)
    expect((await h.run(['assignment', 'add', 'dev', 'inbox', '--cli', '--allow'])).code).toBe(0)
    h.slack.send(dm('e2', 'D1', '2.1'))
    await until('the second reply', () => h.slack.posts.length === 2)
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]).toMatchObject({
      path: '/v1/x',
      query: `?k=${queryValue}`,
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(h.slack.posts[1]?.text).toStartWith('200 ')

    expect((await h.run(['assignment', 'remove', 'dev', 'inbox'])).code).toBe(0)
    h.slack.send(dm('e3', 'D1', '3.1'))
    await until('the third reply', () => h.slack.posts.length === 3)
    expect(upstream.requests).toHaveLength(1)
    expect([h.slack.posts[0]?.text, h.slack.posts[2]?.text]).toEqual([
      expect.stringContaining('403'),
      expect.stringContaining('403'),
    ])

    host.kill()
    upstream.stop()
    const rows = gatewayRows()
    expect(rows.filter((r) => r['route'] === 'cli')).toEqual([
      expect.objectContaining({
        connection_name: 'inbox',
        host: destination,
        port: 443,
        method: 'GET',
        path: '/v1/x',
        query_names: '["k"]',
        decision: 'allow',
        rule: 'default',
        outcome: 'sent',
        status: 200,
      }),
    ])
    expect(rows.every((r) => r['outcome'] !== null && r['turn_id'] !== null)).toBe(true)
    const output = await new Response(host.stdout).text()
    const everything = [output, await new Response(host.stderr).text(), JSON.stringify(rows)]
    for (const text of everything)
      for (const forbidden of [secret, queryValue]) expect(text).not.toContain(forbidden)
  })

  test('the model API and GitHub go the way of a Connection, a replaced value is on the next request without a restart, and no real value leaves the host', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    const host = serveHost('dev', 'reply', {
      steps: [
        [
          {
            kind: 'http',
            url: 'https://api.anthropic.com/v1/models',
            headers: { authorization: 'Bearer container-fake', 'x-api-key': 'container-fake' },
          },
          {
            kind: 'http',
            url: 'https://api.github.com/user',
            headers: { authorization: 'Bearer container-fake' },
            say: true,
          },
        ],
      ],
      upstreams: {
        'api.anthropic.com:443': upstream.origin,
        'api.github.com:443': upstream.origin,
      },
    })
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('the first reply', () => h.slack.posts.length === 1)
    expect(upstream.requests.map((q) => [q.path, q.headers['authorization']])).toEqual([
      ['/v1/models', `Bearer ${tokens.model}`],
      ['/user', `Bearer ${tokens.github}`],
    ])
    expect(upstream.requests[0]?.headers['x-api-key']).toBeUndefined()

    const next = 'github_pat_replacement'
    h.provider.accounts.set(next, 'octocat')
    expect((await h.run(['connection', 'replace', 'gh'], [next])).code).toBe(0)
    h.slack.send(dm('e2', 'D1', '2.1'))
    await until('the second reply', () => h.slack.posts.length === 2)
    expect(upstream.requests.at(-1)?.headers['authorization']).toBe(`Bearer ${next}`)

    host.kill()
    upstream.stop()
    expect(
      gatewayRows()
        .filter((r) => r['route'] === 'cli')
        .map((r) => [r['connection_name'], r['host'], r['rule'], r['outcome']]),
    ).toEqual([
      ['claude', 'api.anthropic.com', 'default', 'sent'],
      ['gh', 'api.github.com', 'default', 'sent'],
      ['claude', 'api.anthropic.com', 'default', 'sent'],
      ['gh', 'api.github.com', 'default', 'sent'],
    ])
    const output = [await new Response(host.stdout).text(), await new Response(host.stderr).text()]
    for (const text of [...output, JSON.stringify(gatewayRows())])
      for (const forbidden of [tokens.model, tokens.github, next])
        expect(text).not.toContain(forbidden)
  })

  const refusedHttp = (path: string) => ({
    kind: 'http' as const,
    url: `https://${destination}${path}`,
    headers: { authorization: 'Bearer container-fake' },
    say: true,
  })

  test('a Rule added or removed while the host runs takes effect from the next request, and an Assignment without --allow asks, which the CLI route refuses with a reason', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    expect(
      (
        await h.run(
          ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
          [secret],
        )
      ).code,
    ).toBe(0)
    expect((await h.run(['assignment', 'add', 'dev', 'inbox', '--cli'])).code).toBe(0)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toContain('ask')
    const host = serveHost('dev', 'reply', {
      steps: [[refusedHttp('/repos/o/r/issues/1')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)

    const turn = async (n: number) => {
      h.slack.send(dm(`r${n}`, 'D1', `${n}.1`))
      await until(`reply ${n}`, () => h.slack.posts.length === n)
      return h.slack.posts[n - 1]?.text ?? ''
    }
    expect(await turn(1)).toContain('approval-required')
    expect(upstream.requests).toHaveLength(0)

    const added = await h.run([
      'rule',
      'add',
      'dev',
      'inbox',
      '--decision',
      'allow',
      '--method',
      'GET',
      '--path',
      '/repos/*/*/issues/**',
    ])
    expect(added.code).toBe(0)
    const id = /added rule (\d+)/.exec(added.out)?.[1] ?? ''
    expect((await h.run(['rule', 'list', 'dev', '--connection', 'inbox'])).out).toContain(
      `${id}\tkurumi\tinbox\tallow\tGET\t*\t/repos/*/*/issues/**\tcli`,
    )
    expect(await turn(2)).toStartWith('200 ')
    expect(upstream.requests.map((q) => q.path)).toEqual(['/repos/o/r/issues/1'])

    expect((await h.run(['rule', 'remove', 'dev', id])).code).toBe(0)
    expect(await turn(3)).toContain('approval-required')
    expect(
      (
        await h.run([
          'rule',
          'add',
          'dev',
          'inbox',
          '--decision',
          'deny',
          '--method',
          '*',
          '--path',
          '/**',
        ])
      ).code,
    ).toBe(0)
    expect(await turn(4)).toContain('"refused":"denied"')
    expect(upstream.requests).toHaveLength(1)

    host.kill()
    upstream.stop()
    expect(
      gatewayRows()
        .filter((r) => r['route'] === 'cli')
        .map((r) => [r['decision'], r['rule'], r['outcome'], r['refusal'], r['status']]),
    ).toEqual([
      ['ask', 'default', 'refused', 'approval-required', null],
      ['allow', `${id}: allow GET /repos/*/*/issues/**`, 'sent', null, 200],
      ['ask', 'default', 'refused', 'approval-required', null],
      ['deny', `${Number(id) + 1}: deny * /**`, 'refused', 'denied', null],
    ])
  })

  test('--allow assigns with allow as the Default Decision, so a request no Rule matches goes through', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    await h.run(
      ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
      [secret],
    )
    expect((await h.run(['assignment', 'add', 'dev', 'inbox', '--cli', '--allow'])).code).toBe(0)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toContain('allow')
    const host = serveHost('dev', 'reply', {
      steps: [[refusedHttp('/anything')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('a1', 'D1', '1.1'))
    await until('the reply', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]?.text).toStartWith('200 ')
    host.kill()
    upstream.stop()
  })

  test('a second Connection with the same destination cannot be assigned to the CLI route of one Agent, and a Rule needs an assigned Connection and a valid pattern', async () => {
    await setupBase()
    await createInstance('dev')
    for (const name of ['first', 'second'])
      await h.run(['connection', 'add', name, '--destination', destination], [])
    expect((await h.run(['assignment', 'add', 'dev', 'first', '--cli'])).code).toBe(0)
    const taken = await h.run(['assignment', 'add', 'dev', 'second', '--cli'])
    expect(taken.code).not.toBe(0)
    expect(taken.err).toContain('first')
    expect((await h.run(['assignment', 'list', 'dev'])).out).not.toContain('second')
    expect((await h.run(['instance', 'show', 'dev'])).out).toContain(
      `assignment: first default: ask cli: ${destination}:443 rules: 0`,
    )

    const rule = (connection: string, path: string) =>
      h.run([
        'rule',
        'add',
        'dev',
        connection,
        '--decision',
        'allow',
        '--method',
        'GET',
        '--path',
        path,
      ])
    const unassigned = await rule('second', '/x')
    expect(unassigned.code).not.toBe(0)
    expect(unassigned.err).toContain('not assigned')
    for (const path of ['x', '/a/**/b', '/a/b*', '/a/%41'])
      expect((await rule('first', path)).code).not.toBe(0)
    expect((await h.run(['rule', 'list', 'dev'])).out).toBe('')
    expect((await h.run(['rule', 'remove', 'dev', '99'])).code).not.toBe(0)
  })

  const stepsTo = (path: string) => [
    [
      {
        kind: 'http',
        url: `https://${destination}${path}`,
        headers: { authorization: 'Bearer container-fake' },
        say: true,
      },
    ],
  ]

  test('replace, stop and resume take effect from the next request, without restarting the host', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    const host = serveHost('dev', 'reply', {
      steps: stepsTo('/v1/x'),
      upstreams: { [`${destination}:443`]: upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)
    await h.run(
      ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
      [secret],
    )
    await h.run(['assignment', 'add', 'dev', 'inbox', '--cli', '--allow'])

    let n = 0
    const turn = async () => {
      n += 1
      const before = h.slack.posts.length
      h.slack.send(dm(`s${n}`, 'D1', `${n}.1`))
      await until(`reply ${n}`, () => h.slack.posts.length === before + 1)
      return h.slack.posts[before]!.text
    }
    const authorizations = () => upstream.requests.map((r) => r.headers.authorization)

    expect(await turn()).toStartWith('200 ')
    const replaced = 'made-up-replacement-value-for-tests'
    expect((await h.run(['connection', 'replace', 'inbox'], [replaced])).code).toBe(0)
    expect(await turn()).toStartWith('200 ')
    expect(authorizations()).toEqual([`Bearer ${secret}`, `Bearer ${replaced}`])

    expect((await h.run(['connection', 'stop', 'inbox'])).code).toBe(0)
    const refused = await turn()
    expect(refused).toStartWith('403 ')
    expect(refused).toContain('connection-stopped')
    expect(upstream.requests).toHaveLength(2)

    expect((await h.run(['connection', 'resume', 'inbox'])).code).toBe(0)
    expect(await turn()).toStartWith('200 ')
    expect(authorizations()).toEqual([
      `Bearer ${secret}`,
      `Bearer ${replaced}`,
      `Bearer ${replaced}`,
    ])

    host.kill()
    upstream.stop()
    for (const text of [
      await new Response(host.stdout).text(),
      await new Response(host.stderr).text(),
    ])
      for (const forbidden of [secret, replaced]) expect(text).not.toContain(forbidden)
  })
})

const keyFile = () => {
  const [name] = readdirSync(h.places.keys)
  return join(h.places.keys, name ?? '')
}
const setup = async () => {
  await setupBase()
  await createInstance('dev')
  await h.run(
    [
      'connection',
      'add',
      'inbox',
      '--destination',
      'api.example.test',
      '--header',
      'authorization',
    ],
    ['made-up-credential-value-for-tests'],
  )
}
const refusal = async (config?: object) => {
  const child = serveHost('dev', 'reply', {}, config)
  const code = await child.exited
  return { code, err: await stderrOf(child) }
}

describe.skipIf(!lockSupported)('host and the key of the connection store', () => {
  test('a store whose key file is missing or does not match exits with the credential code, names both ways out, and makes no key', async () => {
    await setup()
    const file = keyFile()
    const original = readFileSync(file, 'utf8')
    for (const lose of [() => rmSync(file), () => writeFileSync(file, `${'ab'.repeat(32)}\n`)]) {
      lose()
      const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined
      const r = await refusal()
      expect(r.code).toBe(exitCodes.credential)
      expect(r.err).toContain('restore the key file')
      expect(r.err).toContain('kurumi connection discard-credentials --yes')
      expect(existsSync(file) ? readFileSync(file, 'utf8') : undefined).toBe(before)
    }
    writeFileSync(file, original)
    serveHost('dev')
    await until('the right key starts it', () => h.slack.openConnections() === 1)
  })

  test('without a store it exits with the credential code and points at kurumi migrate', async () => {
    await setup()
    rmSync(join(h.home, 'connections.db'))
    const r = await refusal()
    expect(r.code).toBe(exitCodes.credential)
    expect(r.err).toContain('kurumi migrate')
  })

  test('a key file that would sit inside the Kurumi Home keeps the host from starting', async () => {
    await setup()
    const inside = placesOf(join(h.home, 'user'))
    const r = await refusal({ origin: h.origin, places: inside, homePath: h.home })
    expect(r.code).toBe(exitCodes.credential)
    expect(r.err).toContain('inside the Kurumi Home')
  })
})

// 名前を引けない宛先なので、方針を通ったものは `address` で、通らなかったものは `egress` で断られる。
const kinds = (texts: (string | undefined)[]) =>
  texts.map((t) => /"refused":"(\w+)"/.exec(t ?? '')?.[1] ?? t)
const turns = () => {
  let n = 0
  return async () => {
    n++
    h.slack.send(dm(`e${n}`, 'D1', `${n}.1`))
    await until(`reply ${n}`, () => h.slack.posts.length === n)
    return h.slack.posts[n - 1]?.text
  }
}

describe.skipIf(!lockSupported)('host with an Egress Policy', () => {
  test('a restricted Agent reaches only its CLI route and added hosts, and a change takes effect from the next request', async () => {
    await setupBase()
    await createInstance('dev')
    const blocked = 'http://blocked.example.test/x'
    const upstream = fakeUpstream()
    const host = serveHost('dev', 'reply', {
      steps: [
        [{ kind: 'http', url: blocked, say: true }],
        [{ kind: 'http', url: blocked, say: true }],
        [{ kind: 'http', url: blocked, say: true }],
        [{ kind: 'http', url: blocked, say: true }],
        [{ kind: 'http', url: 'https://api.example.test/v1/x', say: true }],
      ],
      upstreams: { 'api.example.test:443': upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)
    const next = turns()
    const run = (...args: string[]) => h.run(args).then((r) => expect(r.code).toBe(0))

    const replies = [await next()]
    await run('egress', 'allow', 'dev', '--host', 'blocked.example.test')
    replies.push(await next())
    await run('egress', 'disallow', 'dev', '--host', 'blocked.example.test')
    replies.push(await next())
    await run('egress', 'set', 'dev', '--policy', 'open')
    replies.push(await next())
    expect(kinds(replies)).toEqual(['egress', 'address', 'egress', 'address'])

    await run('egress', 'set', 'dev', '--policy', 'restricted')
    const add = ['connection', 'add', 'api', '--destination', 'api.example.test']
    expect((await h.run([...add, '--header', 'x-key'], ['made-up-value'])).code).toBe(0)
    await run('assignment', 'add', 'dev', 'api', '--cli', '--allow')
    replies.push(await next())
    expect(replies[4]).toStartWith('200 ')
    expect(upstream.requests).toHaveLength(1)
    host.kill()
    upstream.stop()
  })

  test('an open Agent still cannot reach the host, a LAN or an internal address', async () => {
    await setupBase()
    await createInstance('dev')
    const targets = ['127.0.0.1:9', '169.254.169.254', '[::1]:9']
    const host = serveHost('dev', 'reply', {
      steps: targets.map((t) => [{ kind: 'http', url: `http://${t}/x`, say: true }]),
    })
    await until('connected', () => h.slack.openConnections() === 1)
    expect((await h.run(['egress', 'set', 'dev', '--policy', 'open'])).code).toBe(0)
    const next = turns()
    const replies: (string | undefined)[] = []
    for (const _ of targets) replies.push(await next())
    expect(kinds(replies)).toEqual(targets.map(() => 'address'))
    host.kill()
  })
})
