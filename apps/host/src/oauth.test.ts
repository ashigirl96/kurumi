import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  ConnectionStore,
  ConnectionUnavailable,
  findConnection,
  listConnections,
  readCredential,
} from '@kurumi/connections/store'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import { PortFailure } from '@kurumi/credential-gateway/request'
import { fakeUpstream, memoryPorts } from '@kurumi/credential-gateway/testing'
import { Effect, Exit, Scope } from 'effect'

import { fakeWorktree, harness } from './cli-harness.ts'
import type { CliDeps } from './cli.ts'
import { storeLayer, withStore } from './connection-store.ts'
import { fakeOAuth } from './fixtures/fake-oauth.ts'
import type { KurumiHome } from './home.ts'

let h: ReturnType<typeof harness>
let provider: ReturnType<typeof fakeOAuth>
const cleanups: (() => void | Promise<void>)[] = []

beforeEach(() => {
  h = harness()
  provider = fakeOAuth()
})
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  provider.stop()
  h.cleanup()
})

const dest = 'api.example.test'
const clientSecret = 'client-secret-for-tests'

const homeOf = (): KurumiHome => ({
  path: h.home,
  id: JSON.parse(readFileSync(join(h.home, 'home.json'), 'utf8')).id,
  owner: { kind: 'worktree', worktree: fakeWorktree },
})
const readStore = <A, E>(effect: Effect.Effect<A, E, ConnectionStore>) =>
  withStore(homeOf(), h.places, 'open', effect)

const registerClient = (name = 'acme', ...extra: string[]) =>
  h.run(
    [
      'oauth-client',
      'add',
      name,
      '--client-id',
      'client-1',
      '--authorization-endpoint',
      `${provider.origin}/authorize`,
      '--token-endpoint',
      `${provider.origin}/token`,
      ...extra,
    ],
    [clientSecret],
  )

/** ブラウザの代わり。CLI が出した URL を開くと、偽の提供元が戻り先へ返す */
const browser: Partial<CliDeps> = { openUrl: async (url) => void fetch(url).catch(() => undefined) }

const connect = (name: string, scope = 'read', client = 'acme') =>
  h.run(
    ['connection', 'connect', name, '--client', client, '--destination', dest, '--scope', scope],
    [],
    browser,
  )

const idOf = async (name: string) => {
  const found = await readStore(findConnection({ name }))
  return found?.id ?? ''
}

const expire = (name: string) => {
  const db = new Database(join(h.home, 'connections.db'))
  db.run('UPDATE connections SET oauth_expires_at = ? WHERE name = ?', [Date.now() - 1000, name])
  db.close()
}

const row = (name: string) => {
  const db = new Database(join(h.home, 'connections.db'), { readonly: true })
  const found = db
    .query<Record<string, unknown>, [string]>('SELECT * FROM connections WHERE name = ?')
    .get(name)
  db.close()
  return found ?? {}
}

/** 別のプロセスが貸し出しを取った後、落ちた（貸し出しは切れている） */
const stale = (name: string) => {
  const db = new Database(join(h.home, 'connections.db'))
  db.run('UPDATE connections SET oauth_lease_id = ?, oauth_lease_until = ? WHERE name = ?', [
    'dead-process',
    Date.now() - 1,
    name,
  ])
  db.close()
}

const credentialOf = (id: string) =>
  readStore(readCredential(id)).then(
    (c) => c,
    (e: unknown) => e,
  )

const gateway = async (connectionId: string, respond?: Parameters<typeof fakeUpstream>[0]) => {
  const scope = Scope.makeUnsafe()
  const upstream = fakeUpstream(respond)
  const pki = join(h.dir, 'pki')
  const ca = await Effect.runPromise(ensureCa(pki))
  const home = homeOf()
  const base = memoryPorts({
    assignments: [{ agent: 'a', connectionId, cli: [{ host: dest, port: 443 }] }],
  })
  const provide = <A, E>(effect: Effect.Effect<A, E, ConnectionStore>) =>
    effect.pipe(Effect.provide(storeLayer(home, h.places, 'open')))
  const started = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      ports: {
        ...base,
        connections: {
          get: (id) =>
            provide(findConnection({ id })).pipe(
              Effect.mapError((cause) => new PortFailure({ cause })),
            ),
          credential: (id) =>
            provide(readCredential(id)).pipe(
              Effect.map((c) => (c === null ? null : { value: c.value ?? '' })),
              Effect.mapError((e) =>
                e instanceof ConnectionUnavailable ? e : new PortFailure({ cause: e }),
              ),
            ),
        },
      },
      upstreams: { [`${dest}:443`]: upstream.origin },
      log: () => {},
    }).pipe(Scope.provide(scope)),
  )
  cleanups.push(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    upstream.stop()
  })
  let turn = 0
  const call = async () => {
    turn += 1
    const token = `tok-${turn}`
    await Effect.runPromise(started.register({ token, turnId: turn, agent: 'a' }))
    const proc = Bun.spawn(
      ['curl', '-sS', '-i', '--max-time', '20', '--cacert', ca.bundlePath, `https://${dest}/v1/me`],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HTTPS_PROXY: `http://turn:${token}@127.0.0.1:${started.port}`,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const out = await new Response(proc.stdout).text()
    await proc.exited
    return out
  }
  return { upstream, call }
}

describe('consent, exchange and refresh against a fake provider', () => {
  test('a Connection is made by consent, and a request carries a refreshed value after expiry', async () => {
    expect((await registerClient()).code).toBe(0)
    const connected = await connect('mail')
    expect(connected.err).toBe('')
    expect(connected.out).toContain('authorization server: ' + provider.origin)

    const [authorization] = provider.authorizations
    expect(authorization?.get('code_challenge_method')).toBe('S256')
    expect(authorization?.get('scope')).toBe('read')
    const exchange = provider.calls[0]
    expect(exchange?.form.get('client_secret')).toBe(clientSecret)
    expect(exchange?.form.get('code_verifier')).toBeTruthy()

    const id = await idOf('mail')
    const bytes = readFileSync(join(h.home, 'connections.db'))
    for (const leaked of ['at-1', 'rt-1', clientSecret]) expect(bytes.includes(leaked)).toBe(false)
    expect(await credentialOf(id)).toEqual({ value: 'at-1' })
    expect(provider.refreshCalls()).toHaveLength(0)

    const { upstream, call } = await gateway(id)
    expect(await call()).toContain('"authorization":"Bearer at-1"')

    expire('mail')
    expect(await call()).toContain('"authorization":"Bearer at-2"')
    expect(upstream.requests.map((r) => r.headers['authorization'])).toEqual([
      'Bearer at-1',
      'Bearer at-2',
    ])
    const [refresh] = provider.refreshCalls()
    expect(refresh?.form.get('refresh_token')).toBe('rt-1')
    expect(refresh?.form.get('client_secret')).toBe(clientSecret)
    // 更新用の値は、保管の外にも、口を通った Credential にも出ない
    expect(upstream.requests.map((r) => JSON.stringify(r)).join()).not.toContain('rt-')
    expect(await credentialOf(id)).toEqual({ value: 'at-2' })
  })

  test('a client without a secret consents and refreshes with PKCE alone', async () => {
    let asked = 0
    const added = await h.run(
      [
        'oauth-client',
        'add',
        'pub',
        '--client-id',
        'public-1',
        '--authorization-endpoint',
        `${provider.origin}/authorize`,
        '--token-endpoint',
        `${provider.origin}/token`,
        '--public',
      ],
      [],
      { readValues: async () => (asked++, []) },
    )
    expect(added.code).toBe(0)
    expect(asked).toBe(0)
    expect((await connect('pubmail', 'read', 'pub')).err).toBe('')
    expect(provider.calls[0]?.form.has('client_secret')).toBe(false)
    expect(provider.calls[0]?.form.get('client_id')).toBe('public-1')

    const id = await idOf('pubmail')
    expire('pubmail')
    expect(await credentialOf(id)).toEqual({ value: 'at-2' })
    expect(provider.refreshCalls()[0]?.form.has('client_secret')).toBe(false)
  })

  test('one client makes two Connections with different scopes', async () => {
    await registerClient()
    expect((await connect('mail-read', 'mail.read')).code).toBe(0)
    expect((await connect('mail-send', 'mail.send')).code).toBe(0)
    expect(provider.authorizations.map((a) => a.get('scope'))).toEqual(['mail.read', 'mail.send'])
    const list = await readStore(listConnections)
    expect(list.map((c) => [c.name, c.oauth])).toEqual([
      ['mail-read', { client: 'acme', scope: 'mail.read' }],
      ['mail-send', { client: 'acme', scope: 'mail.send' }],
    ])
    expect(await credentialOf(await idOf('mail-read'))).toEqual({ value: 'at-1' })
    expect(await credentialOf(await idOf('mail-send'))).toEqual({ value: 'at-2' })
    expect((await h.run(['oauth-client', 'remove', 'acme'])).err).toContain('mail-read')
  })

  test('a refused consent makes no Connection', async () => {
    await registerClient()
    const r = await h.run(
      ['connection', 'connect', 'mail', '--client', 'acme', '--destination', dest],
      [],
      {
        openUrl: async (url) => {
          const back = new URL(new URL(url).searchParams.get('redirect_uri') ?? '')
          back.searchParams.set('error', 'access_denied')
          back.searchParams.set('state', new URL(url).searchParams.get('state') ?? '')
          void fetch(back).catch(() => undefined)
        },
      },
    )
    expect(r.code).toBe(1)
    expect(r.err).toContain('access_denied')
    expect(await readStore(listConnections)).toEqual([])
  })

  test('connection replace points an OAuth Connection to reconnect', async () => {
    await registerClient()
    await connect('mail')
    const r = await h.run(['connection', 'replace', 'mail'], ['x'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('kurumi connection reconnect mail')
  })
})

describe('refreshing', () => {
  test('requests after expiry, in this process and in others, refresh once and do not stall the event loop', async () => {
    await registerClient()
    await connect('mail')
    const id = await idOf('mail')
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    provider.state.hold = held
    expire('mail')

    const home = homeOf()
    const children = Array.from({ length: 3 }, () =>
      Bun.spawn(
        [
          'bun',
          join(import.meta.dir, 'fixtures/read-credential.ts'),
          home.path,
          home.id,
          h.places.userHome,
          id,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      ),
    )
    const local = Promise.all(Array.from({ length: 5 }, () => credentialOf(id)))
    // 更新は提供元で止まり、ほかの呼び出しはそれを待つ。どれかが同期で待てば、このプロセスに番が回らず、解く所まで来ない
    while (provider.refreshCalls().length === 0) await Bun.sleep(5)
    // 待つ側が読み直しを何度か回してから解く
    await Bun.sleep(100)
    release()
    const remote = await Promise.all(
      children.map(async (c) => JSON.parse(await new Response(c.stdout).text())),
    )

    expect(provider.refreshCalls()).toHaveLength(1)
    expect(await local).toEqual(Array.from({ length: 5 }, () => ({ value: 'at-2' })))
    expect(remote).toEqual(Array.from({ length: 3 }, () => ({ credential: { value: 'at-2' } })))
  })

  test('a provider that refuses the refresh puts the Connection into reconnect, and later requests stay inside', async () => {
    await registerClient()
    await connect('mail')
    const id = await idOf('mail')
    const { upstream, call } = await gateway(id)
    provider.revokeAll()
    expire('mail')

    const first = await call()
    expect(first).toContain('connection-reconnect')
    expect(first).toContain('kurumi connection reconnect mail')
    expect(row('mail').state).toBe('reconnect')
    const refreshes = provider.refreshCalls().length
    const second = await call()
    expect(second).toContain('connection-reconnect')
    expect(upstream.requests).toHaveLength(0)
    expect(provider.refreshCalls()).toHaveLength(refreshes)
    expect(JSON.stringify(await credentialOf(id))).toContain('reconnect')
  })

  test('a crash after the provider rotated the value ends in reconnect, a crash before it recovers', async () => {
    await registerClient()
    await connect('mail')
    const id = await idOf('mail')
    expire('mail')
    stale('mail')
    expect(await credentialOf(id)).toEqual({ value: 'at-2' })

    expire('mail')
    stale('mail')
    provider.invalidate('rt-2')
    expect(JSON.stringify(await credentialOf(id))).toContain('reconnect')
    expect(row('mail').state).toBe('reconnect')
  })

  test('an authentication error from the upstream is passed on and the request is not sent again', async () => {
    await registerClient()
    await connect('mail')
    const id = await idOf('mail')
    const { upstream, call } = await gateway(id, () => new Response('nope', { status: 401 }))
    const out = await call()
    expect(out).toContain('401')
    expect(upstream.requests).toHaveLength(1)
    expect(provider.refreshCalls()).toHaveLength(0)
  })
})

describe('reconnect and the confirmed endpoints', () => {
  test('reconnect keeps the name, the Assignment and the Rules, and requests pass again', async () => {
    expect((await h.run(['instance', 'create', 'dev'])).code).toBe(0)
    await registerClient()
    await connect('mail')
    const id = await idOf('mail')
    expect((await h.run(['assignment', 'add', 'dev', 'mail', '--cli'])).code).toBe(0)
    expect(
      (
        await h.run([
          'rule',
          'add',
          'dev',
          'mail',
          '--decision',
          'allow',
          '--method',
          'GET',
          '--path',
          '/v1/**',
        ])
      ).code,
    ).toBe(0)
    const before = [
      (await h.run(['assignment', 'list', 'dev'])).out,
      (await h.run(['rule', 'list', 'dev'])).out,
    ]

    provider.revokeAll()
    expire('mail')
    expect(JSON.stringify(await credentialOf(id))).toContain('reconnect')

    const again = await h.run(['connection', 'reconnect', 'mail'], [], browser)
    expect(again.err).toBe('')
    expect(await idOf('mail')).toBe(id)
    expect(provider.authorizations.at(-1)?.get('scope')).toBe('read')
    expect(await credentialOf(id)).toEqual({ value: 'at-2' })
    expect([
      (await h.run(['assignment', 'list', 'dev'])).out,
      (await h.run(['rule', 'list', 'dev'])).out,
    ]).toEqual(before)
    const { call } = await gateway(id)
    expect(await call()).toContain('"authorization":"Bearer at-2"')
  })

  test('changed endpoints stop sending until the user reconnects', async () => {
    await registerClient()
    await connect('mail')
    const id = await idOf('mail')
    const { upstream, call } = await gateway(id)
    expect(await call()).toContain('Bearer at-1')

    const updated = await h.run([
      'oauth-client',
      'update',
      'acme',
      '--token-endpoint',
      `${provider.origin}/token2`,
    ])
    expect(updated.code).toBe(0)
    expire('mail')
    const refused = await call()
    expect(refused).toContain('connection-reconnect')
    expect(upstream.requests).toHaveLength(1)
    expect(provider.calls.every((c) => c.path === '/token')).toBe(true)
    expect(provider.refreshCalls()).toHaveLength(0)

    expect((await h.run(['connection', 'reconnect', 'mail'], [], browser)).err).toBe('')
    expect(provider.calls.at(-1)?.path).toBe('/token2')
    expect(await call()).toContain('"authorization":"Bearer at-2"')
  })

  test('endpoints that are not https are refused, except on this machine', async () => {
    for (const bad of ['http://auth.example.test/authorize', 'ftp://x.test', 'nope']) {
      const r = await h.run([
        'oauth-client',
        'add',
        'x',
        '--client-id',
        'c',
        '--authorization-endpoint',
        bad,
        '--token-endpoint',
        `${provider.origin}/token`,
        '--public',
      ])
      expect(r.code).toBe(1)
    }
  })
})

describe('parameters the client adds to the authorization request', () => {
  test('are sent with every consent, and a provider that then gives a refresh token gives one', async () => {
    provider.state.offlineOnly = true
    const added = await registerClient(
      'google',
      '--authorize-param',
      'access_type=offline',
      '--authorize-param',
      'prompt=consent',
    )
    expect(added.err).toBe('')
    expect((await h.run(['oauth-client', 'list'])).out).toContain(
      'access_type=offline&prompt=consent',
    )
    const connected = await connect('mail', 'read', 'google')
    expect(connected.err).toBe('')
    expect(connected.out).not.toContain('no refresh token')
    const [authorization] = provider.authorizations
    expect(authorization?.get('access_type')).toBe('offline')
    expect(authorization?.get('prompt')).toBe('consent')
    expect(authorization?.get('client_id')).toBe('client-1')

    expire('mail')
    expect(await credentialOf(await idOf('mail'))).toEqual({ value: 'at-2' })
  })

  test('without them, a provider that gives no refresh token is pointed out, and update adds them', async () => {
    provider.state.offlineOnly = true
    await registerClient('google')
    const connected = await connect('mail', 'read', 'google')
    expect(connected.code).toBe(0)
    expect(connected.out).toContain('no refresh token')
    expect(connected.out).toContain('kurumi connection reconnect')

    const updated = await h.run([
      'oauth-client',
      'update',
      'google',
      '--authorize-param',
      'access_type=offline',
    ])
    expect(updated.err).toBe('')
    const again = await h.run(['connection', 'reconnect', 'mail'], [], browser)
    expect(again.err).toBe('')
    expect(again.out).not.toContain('no refresh token')
    expect(provider.authorizations.at(-1)?.get('access_type')).toBe('offline')
  })

  test('cannot replace what Kurumi sets, and must be name=value', async () => {
    const bad = [
      'client_id=evil',
      'redirect_uri=https://evil.test/cb',
      'state=x',
      'code_challenge=x',
      'code_challenge_method=plain',
      'scope=admin',
      'resource=https://evil.test',
      'response_type=token',
      'novalue',
      '=x',
    ]
    for (const [i, param] of bad.entries())
      expect((await registerClient(`c${i}`, '--authorize-param', param)).code).toBe(1)
    expect((await h.run(['oauth-client', 'list'])).out).toBe('')
  })
})
