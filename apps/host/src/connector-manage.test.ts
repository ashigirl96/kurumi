import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Script } from '@kurumi/agent-runtime/testing/fake-connector'
import { fakeConnectorSandbox } from '@kurumi/agent-runtime/testing/fake-connector-sandbox'
import { fakeUpstream } from '@kurumi/credential-gateway/testing'
import { connectorDir, readPin } from '@kurumi/home/connector-store'
import { lockSupported } from '@kurumi/home/lock'

import { harness, tokens } from './cli-harness.ts'
import { stopHosts } from './host-test-kit.ts'

let h: ReturnType<typeof harness>
let scratch: string
const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = []
beforeEach(() => {
  h = harness()
  scratch = mkdtempSync(join(tmpdir(), 'kurumi-conn-'))
  sent = 0
})
afterEach(async () => {
  await stopHosts(children.splice(0))
  h.cleanup()
  rmSync(scratch, { recursive: true, force: true })
})

const serveFixture = join(import.meta.dir, 'fixtures/serve-host.ts')
const secret = 'made-up-credential-value-for-tests'
const destination = 'api.example.test'
const other = 'other.example.test'

const declarationOf = (targets: Record<string, string>) => ({
  connector: 'myconn',
  auth: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
  targets: Object.fromEntries(
    Object.entries(targets).map(([alias, host]) => [
      alias,
      { baseUrl: `https://${host}/`, methods: ['GET'], headers: [] },
    ]),
  ),
})

/** 利用者が書いた Connector の package。宣言は偽の declare が読むために同梱する */
const writePackage = (dir: string, targets: Record<string, string>, extra = '') => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'my-conn', version: '1.0.0', main: 'index.js' }),
  )
  writeFileSync(
    join(dir, 'index.js'),
    `export default function (rl) { rl.setName('myconn') }${extra}\n`,
  )
  writeFileSync(join(dir, 'declaration.json'), JSON.stringify(declarationOf(targets)))
}

const sandbox = fakeConnectorSandbox(() => ({ actions: {} }))
const offline = {
  // 本物は Docker の中の `bun add`。試験は手元の path から、同じ `bun add --exact --ignore-scripts` で取る
  fetchConnector: ({
    image: _image,
    ...o
  }: {
    image: string
    source: string
    stage: string
    sourceDir?: string
  }) => sandbox.fetch(o),
  declareConnector: async (_ref: unknown, _image: string, mount?: string) =>
    JSON.parse(readFileSync(join(mount!, 'node_modules/my-conn/declaration.json'), 'utf8')),
}

const add = (source: string) => h.run(['connector', 'add', 'myconn', '--from', source], [], offline)
const routeAdd = (connection: string) =>
  h.run(['connection', 'route', 'add', connection, '--connector', 'myconn', '--yes'], [], offline)

const connectionOf = async (name: string) => {
  expect(
    (
      await h.run(
        ['connection', 'add', name, '--destination', destination, '--header', 'authorization'],
        [secret],
      )
    ).code,
  ).toBe(0)
}

const routes = (name: string) => {
  const db = new Database(join(h.home, 'connections.db'), { readonly: true })
  try {
    return db
      .query<{ routes: string; destinations: string }, [string]>(
        'select routes, destinations from connections where name = ?',
      )
      .get(name)
  } finally {
    db.close()
  }
}

describe('connector add, update and remove', () => {
  test('adds a connector a user wrote, pins its whole tree, and routes it after the user confirms', async () => {
    writePackage(join(scratch, 'src'), { api: destination })
    await connectionOf('gh')
    const added = await add(join(scratch, 'src'))
    expect(added.err).toBe('')
    expect(added.code).toBe(0)
    const pin = readPin(h.home, 'myconn')!
    expect(pin.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(readdirSync(connectorDir(h.home, 'myconn')).toSorted()).toEqual([pin.digest, 'pin.json'])

    const routed = await routeAdd('gh')
    expect(routed.err).toBe('')
    expect(routed.out).toContain(`target api\thttps://${destination}:443/\tGET`)
    expect(routed.out).toContain(`destination ${destination}:443\tknown`)
    expect(JSON.parse(routes('gh')!.routes).connector.connector).toEqual({
      name: 'myconn',
      origin: 'added',
      digest: pin.digest,
    })
  })

  test('refuses a name that is already added, and a connector whose declaration is unusable, without pinning', async () => {
    writePackage(join(scratch, 'src'), { api: destination })
    expect((await add(join(scratch, 'src'))).code).toBe(0)
    expect((await add(join(scratch, 'src'))).err).toContain('already added')

    writePackage(join(scratch, 'bad'), { api: destination })
    writeFileSync(join(scratch, 'bad/declaration.json'), '{"connector":"my-conn"}')
    const refused = await h.run(['connector', 'add', 'other', '--from', join(scratch, 'bad')], [], {
      ...offline,
      declareConnector: async (_r, _i, mount) =>
        JSON.parse(readFileSync(join(mount!, 'node_modules/my-conn/declaration.json'), 'utf8')),
    })
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('cannot be used')
    expect(readPin(h.home, 'other')).toBeUndefined()
  })

  test('update shows the declaration diff, pins the new tree, and leaves the verified route alone', async () => {
    writePackage(join(scratch, 'src'), { api: destination })
    await connectionOf('gh')
    await add(join(scratch, 'src'))
    await routeAdd('gh')
    const before = routes('gh')!.routes
    const first = readPin(h.home, 'myconn')!.digest

    writePackage(join(scratch, 'src'), { api: destination, extra: other })
    const updated = await h.run(['connector', 'update', 'myconn'], [], offline)
    expect(updated.err).toBe('')
    expect(updated.out).toContain(`gh\t+ extra `)
    expect(updated.out).toContain(`destination ${other}:443 new`)
    expect(updated.out).toContain('keep their verified copy')
    expect(readPin(h.home, 'myconn')!.digest).not.toBe(first)
    expect(readdirSync(connectorDir(h.home, 'myconn'))).toHaveLength(2)
    expect(routes('gh')!.routes).toBe(before)

    const again = await h.run(['connector', 'update', 'myconn'], [], offline)
    expect(again.out).toContain('is up to date')
  })

  test('a relative path is pinned as an absolute path, so update reads it from any directory', async () => {
    writePackage(join(scratch, 'src'), { api: destination })
    const cwd = process.cwd()
    try {
      process.chdir(scratch)
      expect((await add('src')).code).toBe(0)
      expect(readPin(h.home, 'myconn')).toMatchObject({
        kind: 'path',
        source: join(realpathSync(scratch), 'src'),
      })
      const first = readPin(h.home, 'myconn')!.digest
      process.chdir(tmpdir())
      writePackage(join(scratch, 'src'), { api: destination, extra: other })
      const updated = await h.run(['connector', 'update', 'myconn'], [], offline)
      expect(updated.err).toBe('')
      expect(readPin(h.home, 'myconn')!.digest).not.toBe(first)
    } finally {
      process.chdir(cwd)
    }
  })

  test('update refuses a pinned path that is gone, without looking it up elsewhere, and keeps the pin', async () => {
    writePackage(join(scratch, 'src'), { api: destination })
    await add(join(scratch, 'src'))
    const pin = readPin(h.home, 'myconn')
    rmSync(join(scratch, 'src'), { recursive: true })
    let fetched = 0
    const updated = await h.run(['connector', 'update', 'myconn'], [], {
      ...offline,
      fetchConnector: async () => void (fetched += 1),
    })
    expect(updated.code).toBe(1)
    expect(updated.err).toContain('no longer exists')
    expect(fetched).toBe(0)
    expect(readPin(h.home, 'myconn')).toEqual(pin)
  })

  test('remove drops only the routes: the connection, its destinations and its credential stay', async () => {
    writePackage(join(scratch, 'src'), { api: destination })
    await connectionOf('gh')
    await add(join(scratch, 'src'))
    await routeAdd('gh')
    const destinations = routes('gh')!.destinations

    const removed = await h.run(['connector', 'remove', 'myconn', '--yes'], [], offline)
    expect(removed.out).toContain('1 route(s)')
    expect(JSON.parse(routes('gh')!.routes).connector).toBeUndefined()
    expect(routes('gh')!.destinations).toBe(destinations)
    expect(readPin(h.home, 'myconn')).toBeUndefined()
    expect((await h.run(['connection', 'list'])).out).toContain('gh')
  })
})

const serveHost = (extra: object) => {
  const child = Bun.spawn(
    [
      'bun',
      serveFixture,
      JSON.stringify({ origin: h.origin, places: h.places, homePath: h.home }),
      h.slack.apiBase,
      'reply',
      JSON.stringify(extra),
    ],
    { stdout: 'pipe', stderr: 'pipe', detached: true },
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

let sent = 0
const turn = async () => {
  const before = h.slack.posts.length
  h.slack.send({
    type: 'events_api',
    envelope_id: `e${(sent += 1)}`,
    payload: {
      event: {
        type: 'message',
        channel: 'D1',
        channel_type: 'im',
        ts: `${sent}.1`,
        text: 'やあ',
        user: 'U1',
      },
    },
  })
  await until('reply', () => h.slack.posts.length === before + 1)
  const text = h.slack.posts.at(-1)?.text ?? ''
  const body: Record<string, any> = JSON.parse(text.slice(text.indexOf(' ') + 1))
  return body
}

const call = (connection: string) => ({
  kind: 'http' as const,
  url: 'http://kurumi.invalid/v1/call',
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ connection, action: 'myconn.thing', input: {} }),
  say: true,
})
const asking = (target: string): Script => ({
  actions: {
    'myconn.thing': [
      {
        kind: 'request',
        request: { target, method: 'GET', path: 'x', headers: { Accept: 'application/json' } },
      },
      { kind: 'return', value: { done: true } },
    ],
  },
})

const prepare = async () => {
  h.slack.identity.teamId = 'T1'
  h.slack.identity.botId = 'B1'
  await h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  await h.run(
    ['connection', 'add', 'app-a', '--from', 'slack-app', '--yes'],
    [tokens.app, tokens.bot],
  )
  await h.run(['migrate'])
  await h.run([
    ...'agent set --agent kurumi --model opus'.split(' '),
    ...'--git-name K --git-email k@example.com --slack-app app-a'.split(' '),
  ])
  await h.run(['assignment', 'add', 'claude', '--agent', 'kurumi', '--cli', '--allow'])
  await h.run(['set', '--slack-user', 'U1'])
  writePackage(join(scratch, 'src'), { api: destination })
  await connectionOf('inbox')
  await add(join(scratch, 'src'))
  await routeAdd('inbox')
  await h.run(['assignment', 'add', 'inbox', '--allow'])
}

describe.skipIf(!lockSupported)('an Agent calls an added Connector', () => {
  test('the pinned code runs and the request reaches the verified destination', async () => {
    await prepare()
    const upstream = fakeUpstream()
    serveHost({
      steps: [[call('inbox')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: asking('api'),
    })
    await until('connected', () => h.slack.openConnections() === 1)
    expect(await turn()).toMatchObject({ ok: true, value: { done: true } })
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]?.headers['authorization']).toBe(`Bearer ${secret}`)
    upstream.stop()
  })

  test('a tree that no longer matches its pin does not run', async () => {
    await prepare()
    const dir = join(connectorDir(h.home, 'myconn'), readPin(h.home, 'myconn')!.digest)
    writeFileSync(join(dir, 'node_modules/my-conn/index.js'), 'throw new Error("changed")\n')
    serveHost({ steps: [[call('inbox')]], connectorScript: asking('api') })
    await until('connected', () => h.slack.openConnections() === 1)
    const body = await turn()
    expect(body).toMatchObject({ ok: false, error: { kind: 'sandbox-failed' } })
    expect(body['error'].message).toContain('does not match its pin')
  })

  test('after an update adds a destination, the new code runs but only the verified destinations are reachable, with the reason', async () => {
    await prepare()
    writePackage(join(scratch, 'src'), { api: destination, extra: other })
    expect((await h.run(['connector', 'update', 'myconn'], [], offline)).code).toBe(0)
    const upstream = fakeUpstream()
    serveHost({
      steps: [[call('inbox')], [call('inbox')]],
      upstreams: { [`${destination}:443`]: upstream.origin, [`${other}:443`]: upstream.origin },
      connectorScript: asking('extra'),
    })
    await until('connected', () => h.slack.openConnections() === 1)
    const refused = await turn()
    expect(refused).toMatchObject({ ok: false, error: { kind: 'destination' } })
    expect(refused['requests'].refused[0].kind).toBe('destination')
    expect(upstream.requests).toHaveLength(0)

    // 確かめ直すと、増えた宛先に送れる
    expect((await routeAdd('inbox')).code).toBe(0)
  })
})
