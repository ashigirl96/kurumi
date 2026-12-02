import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Script } from '@kurumi/agent-runtime/testing/fake-connector'
import { fakeUpstream } from '@kurumi/credential-gateway/testing'

import { harness, tokens } from './cli-harness.ts'
import { lockSupported } from './lock.ts'

let h: ReturnType<typeof harness>
const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = []
beforeEach(() => {
  h = harness()
  sent = 0
})
afterEach(() => {
  for (const c of children.splice(0)) c.kill()
  h.cleanup()
})

const serveFixture = join(import.meta.dir, 'fixtures/serve-host.ts')
const secret = 'made-up-credential-value-for-tests'
const other = 'made-up-other-credential-for-tests'
const destination = 'api.example.test'

const declaration = {
  connector: 'github',
  auth: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
  targets: {
    api: {
      baseUrl: `https://${destination}/`,
      methods: ['GET', 'POST'],
      headers: ['x-api-version'],
    },
  },
}
const declares = (d: unknown = declaration) => ({ declareConnector: async () => d })

const setupBase = async () => {
  await h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  await h.run(['connection', 'add', 'gh', '--from', 'github', '--yes'], [tokens.github])
  h.slack.identity.teamId = 'T1'
  h.slack.identity.botId = 'B1'
  await h.run(['credential', 'add', 'app-a', '--kind', 'slack'], [tokens.app, tokens.bot])
  await h.run(['instance', 'create', 'dev'])
  await h.run([
    'agent',
    'set',
    'dev',
    '--agent',
    'kurumi',
    '--model',
    'opus',
    '--git-name',
    'Kurumi',
    '--git-email',
    'k@example.com',
    '--slack-credential',
    'app-a',
  ])
  for (const name of ['claude', 'gh'])
    await h.run(['assignment', 'add', 'dev', name, '--agent', 'kurumi', '--cli', '--allow'])
  await h.run(['instance', 'set', 'dev', '--slack-user', 'U1'])
}

const connectionWithRoute = async (name: string, value: string, over: object = declares()) => {
  expect(
    (
      await h.run(
        ['connection', 'add', name, '--destination', destination, '--header', 'authorization'],
        [value],
      )
    ).code,
  ).toBe(0)
  const added = await h.run(
    ['connection', 'route', 'add', name, '--connector', 'github', '--yes'],
    [],
    over,
  )
  expect(added.err).toBe('')
  expect(added.code).toBe(0)
}

const serveHost = (extra: object) => {
  const file = join(h.dir, 'keychain.json')
  writeFileSync(file, JSON.stringify(Object.fromEntries(h.keychain.entries)))
  const child = Bun.spawn(
    [
      'bun',
      serveFixture,
      JSON.stringify({ origin: h.origin, places: h.places, homePath: h.home }),
      'dev',
      file,
      h.slack.apiBase,
      'reply',
      JSON.stringify(extra),
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  children.push(child)
  return child
}

const until = async (what: string, condition: () => boolean) => {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

const dm = (n: number) => ({
  type: 'events_api',
  envelope_id: `e${n}`,
  payload: {
    event: {
      type: 'message',
      channel: 'D1',
      channel_type: 'im',
      ts: `${n}.1`,
      text: 'やあ',
      user: 'U1',
    },
  },
})

const callStep = (
  connection: string,
  action = 'github.repository.get',
  input: unknown = { owner: 'o', repo: 'r' },
) => ({
  kind: 'http' as const,
  url: 'http://kurumi.invalid/v1/call',
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ connection, action, input }),
  say: true,
})

const get = (path: string, over: object = {}) => ({
  target: 'api',
  method: 'GET',
  path,
  headers: { Accept: 'application/json' },
  ...over,
})
const script = (...request: unknown[]): Script => ({
  actions: {
    'github.repository.get': [
      ...request.map((r) => ({ kind: 'request' as const, request: r })),
      { kind: 'return' as const, value: { full_name: 'o/r' } },
    ],
  },
})

const gatewayRows = () => {
  const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>('select * from gateway_requests order by id').all()
  } finally {
    db.close()
  }
}

/** Agent に見えた答え。fake の Agent は、返った status と本文を発言にする */
const answers = () =>
  h.slack.posts.map((p) => {
    const text = p.text ?? ''
    const i = text.indexOf(' ')
    const body: Record<string, any> = JSON.parse(text.slice(i + 1))
    return { status: Number(text.slice(0, i)), body }
  })

let sent = 0
const turns = async (n: number) => {
  for (let i = 0; i < n; i++) {
    const before = h.slack.posts.length
    h.slack.send(dm((sent += 1)))
    await until(`reply ${i}`, () => h.slack.posts.length === before + 1)
  }
}

describe('connection route add', () => {
  test('shows the targets, adds the route and the destinations, and a second run changes nothing', async () => {
    await h.run(
      ['connection', 'add', 'gh', '--destination', destination, '--header', 'authorization'],
      [secret],
    )
    const added = await h.run(
      ['connection', 'route', 'add', 'gh', '--connector', 'github', '--yes'],
      [],
      declares(),
    )
    expect(added.code).toBe(0)
    expect(added.out).toContain(`target api\thttps://${destination}:443/\tGET,POST\tx-api-version`)
    expect(added.out).toContain(
      `destination ${destination}:443\tknown\tauthorization: Bearer {value}`,
    )
    expect((await h.run(['connection', 'list'])).out).toContain('cli,connector')
    expect(
      (
        await h.run(
          ['connection', 'route', 'add', 'gh', '--connector', 'github', '--yes'],
          [],
          declares(),
        )
      ).code,
    ).toBe(0)
  })

  test('needs --yes without a terminal, and writes nothing without it', async () => {
    await h.run(
      ['connection', 'add', 'gh', '--destination', destination, '--header', 'authorization'],
      [secret],
    )
    const refused = await h.run(
      ['connection', 'route', 'add', 'gh', '--connector', 'github'],
      [],
      declares(),
    )
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('--yes')
    expect((await h.run(['connection', 'list'])).out).not.toContain('connector')
  })

  const bad = (name: string, d: object, reason: string) =>
    test(`refuses a declaration with ${name}, and writes nothing`, async () => {
      await h.run(
        ['connection', 'add', 'gh', '--destination', destination, '--header', 'authorization'],
        [secret],
      )
      const result = await h.run(
        ['connection', 'route', 'add', 'gh', '--connector', 'github', '--yes'],
        [],
        declares(d),
      )
      expect(result.code).toBe(1)
      expect(result.err).toContain(reason)
      expect((await h.run(['connection', 'list'])).out).not.toContain('connector')
    })
  const target = (t: object) => ({
    ...declaration,
    targets: { api: { ...declaration.targets.api, ...t } },
  })
  bad('an http base URL', target({ baseUrl: `http://${destination}/` }), 'only https')
  bad('user information', target({ baseUrl: `https://u:p@${destination}/` }), 'user information')
  bad('a query', target({ baseUrl: `https://${destination}/?a=1` }), 'query')
  bad('a wildcard host', target({ baseUrl: 'https://*.example.test/' }), 'not a plain name')
  bad('a header that carries a credential', target({ headers: ['authorization'] }), 'not allowed')
  bad('a header in upper case', target({ headers: ['X-Api-Version'] }), 'lower case')
  bad('a method override header', target({ headers: ['x-http-method-override'] }), 'not allowed')
  bad('a method it does not know', target({ methods: ['TRACE'] }), 'not allowed')
  bad('a field it does not know', { ...declaration, extra: 1 }, 'unknown shape')
  bad(
    'an attachment it cannot make',
    { ...declaration, auth: { kind: 'unsupported', reason: 'oauth2' } },
    'oauth2',
  )
  bad('another connector name', { ...declaration, connector: 'slack' }, 'names slack')

  test('refuses a destination the connection already uses with another way of attaching', async () => {
    await h.run(
      [
        'connection',
        'add',
        'gh',
        '--destination',
        destination,
        '--header',
        'x-api-key',
        '--format',
        '{value}',
      ],
      [secret],
    )
    const result = await h.run(
      ['connection', 'route', 'add', 'gh', '--connector', 'github', '--yes'],
      [],
      declares(),
    )
    expect(result.code).toBe(1)
    expect(result.out).toContain('conflict')
    expect(result.err).toContain('different way of attaching')
  })
})

const ready = async (extra: object, assign = ['--allow']) => {
  await setupBase()
  await connectionWithRoute('inbox', secret)
  expect((await h.run(['assignment', 'add', 'dev', 'inbox', ...assign])).code).toBe(0)
  const host = serveHost(extra)
  await until('connected', () => h.slack.openConnections() === 1)
  return host
}

describe.skipIf(!lockSupported)('an Agent calls a Connector action', () => {
  test('the request Host builds reaches the upstream once with the credential, and the record carries the unverified labels', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep('inbox')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(
        get('repos/o/r?q=1', { headers: { Accept: 'application/json', 'X-API-Version': '1' } }),
      ),
    })
    await turns(1)
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]).toMatchObject({
      method: 'GET',
      path: '/repos/o/r',
      query: '?q=1',
      headers: { authorization: `Bearer ${secret}`, 'user-agent': 'kurumi', 'x-api-version': '1' },
    })
    expect(answers()[0]).toMatchObject({
      status: 200,
      body: {
        ok: true,
        value: { full_name: 'o/r' },
        requests: { sent: 1, refused: [], unknown: 0 },
      },
    })
    host.kill()
    upstream.stop()
    expect(gatewayRows().filter((r) => r['route'] === 'connector')).toEqual([
      expect.objectContaining({
        connection_name: 'inbox',
        host: destination,
        method: 'GET',
        path: '/repos/o/r',
        query_names: '["q"]',
        decision: 'allow',
        outcome: 'sent',
        status: 200,
        label_connector: 'github',
        label_action: 'github.repository.get',
      }),
    ])
    const everything = [
      await new Response(host.stdout).text(),
      await new Response(host.stderr).text(),
      JSON.stringify(gatewayRows()),
      JSON.stringify(h.slack.posts),
    ]
    for (const text of everything) expect(text).not.toContain(secret)
  })

  const refused: readonly (readonly [string, unknown, string])[] = [
    ['an alias that was not verified', get('x', { target: 'upload' }), 'destination'],
    ['a field it does not know', get('x', { destination: 'evil.example.test' }), 'malformed'],
    [
      'a header it did not allow',
      get('x', { headers: { Authorization: 'Bearer mine' } }),
      'malformed',
    ],
    ['a path that climbs out', get('a/../../x'), 'malformed'],
  ]
  for (const [name, request, kind] of refused)
    test(`refuses ${name} without sending, and the Agent gets the reason`, async () => {
      const upstream = fakeUpstream()
      const host = await ready({
        steps: [[callStep('inbox')]],
        upstreams: { [`${destination}:443`]: upstream.origin },
        connectorScript: script(request),
      })
      await turns(1)
      expect(upstream.requests).toHaveLength(0)
      expect(answers()[0]?.body).toMatchObject({
        ok: false,
        error: { kind },
        requests: { sent: 0, refused: [{ kind }] },
      })
      host.kill()
      upstream.stop()
      expect(gatewayRows().map((r) => [r['outcome'], r['refusal']])).toEqual([['refused', kind]])
    })

  test('a Rule that denies or asks keeps the request inside, and the Agent is told', async () => {
    const upstream = fakeUpstream()
    const host = await ready(
      {
        steps: [[callStep('inbox')]],
        upstreams: { [`${destination}:443`]: upstream.origin },
        connectorScript: script(get('repos/o/r')),
      },
      [],
    )
    await turns(1)
    expect(answers()[0]?.body).toMatchObject({ ok: false, error: { kind: 'approval-required' } })
    await h.run([
      'rule',
      'add',
      'dev',
      'inbox',
      '--decision',
      'deny',
      '--method',
      'GET',
      '--path',
      '/repos/**',
    ])
    await turns(1)
    expect(answers()[1]?.body).toMatchObject({ ok: false, error: { kind: 'denied' } })
    expect(upstream.requests).toHaveLength(0)
    host.kill()
    upstream.stop()
  })

  test('a connection that is not assigned and a connection that does not exist get the same answer', async () => {
    const upstream = fakeUpstream()
    await setupBase()
    await connectionWithRoute('inbox', secret)
    const host = serveHost({
      steps: [[callStep('inbox')], [callStep('ghost')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(get('repos/o/r')),
    })
    await until('connected', () => h.slack.openConnections() === 1)
    await turns(2)
    const [a, b] = answers().map((x) => x.body['error'])
    expect(a.kind).toBe('unassigned')
    expect(b.kind).toBe('unassigned')
    expect(a.message.replaceAll('inbox', 'X')).toBe(b.message.replaceAll('ghost', 'X'))
    expect(upstream.requests).toHaveLength(0)
    host.kill()
    upstream.stop()
  })

  test('two connections with their own credentials cannot use each other', async () => {
    const upstream = fakeUpstream()
    await setupBase()
    await connectionWithRoute('inbox', secret)
    await connectionWithRoute('other', other)
    await h.run(['assignment', 'add', 'dev', 'inbox', '--allow'])
    await h.run(['assignment', 'add', 'dev', 'other', '--allow'])
    const host = serveHost({
      steps: [[callStep('inbox')], [callStep('other')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(get('repos/o/r')),
    })
    await until('connected', () => h.slack.openConnections() === 1)
    await turns(2)
    expect(upstream.requests.map((r) => r.headers['authorization'])).toEqual([
      `Bearer ${secret}`,
      `Bearer ${other}`,
    ])
    host.kill()
    upstream.stop()
    expect(gatewayRows().map((r) => r['connection_name'])).toEqual(['inbox', 'other'])
  })

  test('an upstream that does not answer is reported as unknown, and is not sent twice', async () => {
    const upstream = fakeUpstream(() => new Promise<Response>(() => {}))
    const host = await ready({
      steps: [[callStep('inbox')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(get('repos/o/r')),
      callTimeoutMs: 300,
    })
    await turns(1)
    expect(upstream.requests).toHaveLength(1)
    expect(answers()[0]?.body).toMatchObject({
      ok: false,
      error: { kind: 'unknown' },
      requests: { unknown: 1 },
    })
    host.kill()
    upstream.stop()
    expect(gatewayRows().map((r) => r['outcome'])).toEqual(['unknown'])
  })

  test('a sandbox that breaks the protocol is thrown away and the Agent is told', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep('inbox')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: {
        actions: {
          'github.repository.get': [
            { kind: 'request-as', call: 'forged', request: get('repos/o/r') },
          ],
        },
      },
    })
    await turns(1)
    expect(upstream.requests).toHaveLength(0)
    expect(answers()[0]?.body).toMatchObject({ ok: false, error: { kind: 'sandbox-failed' } })
    host.kill()
    upstream.stop()
    expect(gatewayRows()).toEqual([])
  })

  test('a call the entrance does not know is answered with the way to call', async () => {
    const host = await ready({
      steps: [[{ ...callStep('inbox'), url: 'http://kurumi.invalid/v1/nope' }]],
      connectorScript: script(get('repos/o/r')),
    })
    await turns(1)
    expect(answers()[0]?.status).toBe(404)
    host.kill()
  })
})
