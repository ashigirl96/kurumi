import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { Agent, request as httpsRequest } from 'node:https'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TLSSocket, connect as tlsConnect } from 'node:tls'

import type { Connection } from '@kurumi/connections/model'
import { Effect, Exit, Scope } from 'effect'

import { ensureCa } from './ca.ts'
import { startCredentialGateway } from './gateway.ts'
import type { RefusalKind } from './request.ts'
import { type MemoryRule, fakeUpstream, memoryPorts } from './testing.ts'

const destination = { host: 'api.example.test', port: 443 }
const secret = 'SECRET-VALUE-FOR-TESTS'
const queryValue = 'QUERY-VALUE-FOR-TESTS'
const bodyText = 'BODY-TEXT-FOR-TESTS'

const connection: Connection = {
  id: 'c1',
  name: 'example',
  service: 'api.example.test',
  account: null,
  model: false,
  state: 'usable',
  destinations: [
    {
      ...destination,
      attach: { kind: 'header', header: 'authorization', format: 'Bearer {value}' },
    },
  ],
  routes: { cli: { destinations: [destination] } },
  verify: null,
}

const dir = mkdtempSync(join(tmpdir(), 'kurumi-cli-route-test-'))
const scope = Scope.makeUnsafe()
const upstream = fakeUpstream()
const ports = memoryPorts({
  connections: [connection],
  credentials: { c1: { value: secret } },
  assignments: [{ agent: 'a', connectionId: 'c1', cli: [destination] }],
})
const pristine = structuredClone({ ...ports.state, egress: undefined })

let gatewayPort = 0
let caPem = ''
let bundlePath = ''
let counter = 0
let register: (agent?: string) => Promise<string>

beforeAll(async () => {
  const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
  caPem = ca.certPem
  bundlePath = ca.bundlePath
  const gateway = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      credentials: new Map(),
      ports,
      upstreams: { 'api.example.test:443': upstream.origin },
      log: () => {},
    }).pipe(Scope.provide(scope)),
  )
  gatewayPort = gateway.port
  register = async (agent = 'a') => {
    const token = `tok-${(counter += 1)}`
    await Effect.runPromise(gateway.register({ token, turnId: counter, agent }))
    return token
  }
})

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  upstream.stop()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  upstream.requests.length = 0
  ports.seen.length = 0
  ports.state.connections.clear()
  ports.state.connections.set('c1', connection)
  ports.state.credentials.clear()
  ports.state.credentials.set('c1', { value: secret })
  ports.state.assignments.splice(0, ports.state.assignments.length, ...pristine.assignments)
  ports.state.egress = () => 'allow'
  ports.state.failRecords = false
})

const curl = async (token: string, args: string[]) => {
  const proc = Bun.spawn(
    ['curl', '-sS', '-i', '--max-time', '20', '--cacert', bundlePath, ...args],
    {
      env: {
        PATH: process.env['PATH'] ?? '',
        HTTPS_PROXY: `http://turn:${token}@127.0.0.1:${gatewayPort}`,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited])
  const [head = '', ...rest] = out
    .replace(/^HTTP\/1\.1 200 Connection Established\r\n\r\n/i, '')
    .split('\r\n\r\n')
  const status = Number(head.split(' ')[1])
  const headers = Object.fromEntries(
    head
      .split('\r\n')
      .slice(1)
      .map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]),
  )
  return { status, headers, body: rest.join('\r\n\r\n'), err, code }
}

const get = (token: string, path = '/v1/x') =>
  curl(token, [
    '-H',
    'Authorization: Bearer container-fake',
    `https://${destination.host}${path}?k=${queryValue}`,
  ])

const assign = (defaultDecision: 'allow' | 'ask' | 'deny', rules: MemoryRule[]) =>
  ports.state.assignments.splice(0, 1, {
    agent: 'a',
    connectionId: 'c1',
    defaultDecision,
    cli: [destination],
    rules,
  })
const ask = async (path: string, extra: string[] = []) =>
  curl(await register(), [...extra, `https://${destination.host}${path}`])

describe('CLI の Route', () => {
  test('割り当てた Connection の宛先には、付け方どおりに値が付き、同じ名前のヘッダーは上流に届かない', async () => {
    const r = await get(await register())
    expect(r.status).toBe(200)
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]).toMatchObject({
      method: 'GET',
      path: '/v1/x',
      query: `?k=${queryValue}`,
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(ports.seen).toEqual([
      {
        entry: expect.objectContaining({
          route: 'cli',
          connectionId: 'c1',
          connectionName: 'example',
          host: destination.host,
          method: 'GET',
          path: '/v1/x',
          queryNames: ['k'],
          decision: 'allow',
          rule: 'default',
        }),
        result: expect.objectContaining({ outcome: 'sent', status: 200 }),
      },
    ])
  })

  const refusals: [string, () => void, RefusalKind][] = [
    [
      'stopped',
      () => ports.state.connections.set('c1', { ...connection, state: 'stopped' }),
      'connection-stopped',
    ],
    [
      'reconnect',
      () => ports.state.connections.set('c1', { ...connection, state: 'reconnect' }),
      'connection-reconnect',
    ],
    [
      'この Route で確かめていない宛先',
      () =>
        ports.state.connections.set('c1', { ...connection, routes: { cli: { destinations: [] } } }),
      'destination',
    ],
    [
      'Decision が deny',
      () =>
        ports.state.assignments.splice(0, 1, {
          agent: 'a',
          connectionId: 'c1',
          defaultDecision: 'deny',
          cli: [destination],
        }),
      'denied',
    ],
    [
      'Decision が ask（承認の口がまだ無い）',
      () =>
        ports.state.assignments.splice(0, 1, {
          agent: 'a',
          connectionId: 'c1',
          defaultDecision: 'ask',
          cli: [destination],
        }),
      'approval-required',
    ],
  ]
  for (const [name, change, kind] of refusals)
    test(`${name}の要求は、上流に届かず、403 と理由で断る`, async () => {
      change()
      const r = await get(await register())
      expect(r.status).toBe(403)
      expect(r.headers['x-kurumi-refusal']).toBe(kind)
      expect(JSON.parse(r.body)).toMatchObject({ kurumi: { refused: kind } })
      expect(r.body).not.toContain(secret)
      expect(upstream.requests).toHaveLength(0)
      expect(ports.seen).toHaveLength(1)
      expect(ports.seen[0]?.result).toEqual({ outcome: 'refused', refusal: kind })
    })

  describe('Rule と Decision', () => {
    test('許可の Rule が当たる要求は通り、当たらない要求は Default Decision（承認）で、理由付きで断る', async () => {
      assign('ask', [{ decision: 'allow', method: 'GET', path: '/repos/*/*/issues/**' }])
      expect((await ask('/repos/o/r/issues/1')).status).toBe(200)
      expect(ports.seen[0]?.entry).toMatchObject({
        decision: 'allow',
        rule: '1: allow GET /repos/*/*/issues/**',
      })
      const r = await ask('/repos/o/r/pulls/1')
      expect(r.status).toBe(403)
      expect(r.headers['x-kurumi-refusal']).toBe('approval-required')
      expect(JSON.parse(r.body).kurumi.message).toContain('kurumi rule add')
      expect(ports.seen[1]?.entry).toMatchObject({ decision: 'ask', rule: 'default' })
      expect(upstream.requests.map((q) => q.path)).toEqual(['/repos/o/r/issues/1'])
    })

    test('1 つの指定で許可にした Assignment は、Rule に当たらない要求も通る', async () => {
      assign('allow', [])
      expect((await ask('/anything')).status).toBe(200)
    })

    test('許可と拒否の Rule が両方当たる要求は断る', async () => {
      assign('allow', [
        { decision: 'allow', method: '*', path: '/v1/**' },
        { decision: 'deny', method: 'GET', path: '/v1/x' },
      ])
      const r = await ask('/v1/x')
      expect(r.headers['x-kurumi-refusal']).toBe('denied')
      expect(ports.seen[0]?.entry.rule).toBe('2: deny GET /v1/x')
      expect(upstream.requests).toHaveLength(0)
    })

    test('1 区切りの任意は区切りの単位で当たり、末尾の残り全部は 0 個以上に当たる', async () => {
      assign('deny', [{ decision: 'allow', method: 'GET', path: '/a/*/c/**' }])
      expect((await ask('/a/b/c')).status).toBe(200)
      expect((await ask('/a/b/c/d/e')).status).toBe(200)
      expect((await ask('/a/b/b/c')).status).toBe(403)
      expect((await ask('/a/c')).status).toBe(403)
      expect(upstream.requests).toHaveLength(2)
    })

    test('% の書き方を変えても拒否の Rule は抜けられず、送る path は 1 byte も変わらない', async () => {
      assign('allow', [{ decision: 'deny', method: 'GET', path: '/v1/secret' }])
      expect((await ask('/v1/%73ecret')).headers['x-kurumi-refusal']).toBe('denied')
      assign('deny', [{ decision: 'allow', method: 'GET', path: '/v1/file' }])
      expect((await ask('/v1/f%69le')).status).toBe(200)
      expect(upstream.requests[0]?.path).toBe('/v1/f%69le')
    })

    test('Rule を書き換えると、開いた接続の次の要求から効く', async () => {
      assign('deny', [])
      expect((await ask('/p')).status).toBe(403)
      assign('deny', [{ decision: 'allow', method: 'GET', path: '/p' }])
      expect((await ask('/p')).status).toBe(200)
    })
  })

  describe('Rule の path は、上流が同じ資源として扱う書き方でも抜けられない', () => {
    test('拒否の Rule は末尾の /・大文字小文字・; 以降の違いで抜けられず、許可の Rule は末尾の /・大文字小文字の違いでは当たらない', async () => {
      for (const path of ['/repos/a/b/', '/Repos/a/b', '/repos/a/b;x']) {
        assign('allow', [{ decision: 'deny', method: 'GET', path: '/repos/*/*' }])
        expect((await ask(path)).headers['x-kurumi-refusal']).toBe('denied')
      }
      for (const path of ['/repos/a/b/', '/Repos/a/b']) {
        assign('deny', [{ decision: 'allow', method: 'GET', path: '/repos/*/*' }])
        expect((await ask(path)).headers['x-kurumi-refusal']).toBe('denied')
      }
      expect(upstream.requests).toHaveLength(0)
    })
  })

  describe('意味が変わりうる要求は、外へ出ずに断る', () => {
    const targets = [
      '/a/../b',
      '/a/./b',
      '/a//b',
      '/a%2fb',
      '/a%2Fb',
      '/a%5Cb',
      '/a/%2e%2e/b',
      '/a%00',
      '/a/%zz',
      '/a\\b',
      '/a#x',
    ]
    for (const target of targets)
      test(`request-target ${target}`, async () => {
        const r = await curl(await register(), [
          '--request-target',
          target,
          `https://${destination.host}/`,
        ])
        expect(r.status).toBe(403)
        expect(r.headers['x-kurumi-refusal']).toBe('malformed')
        expect(upstream.requests).toHaveLength(0)
        expect(ports.seen[0]?.result).toEqual({ outcome: 'refused', refusal: 'malformed' })
        expect(ports.seen[0]?.entry).toMatchObject({ host: destination.host, method: null })
      })

    for (const query of [
      '_method=DELETE',
      '.method=DELETE',
      '%20_method=DELETE',
      'a=1;_method=DELETE',
    ])
      test(`クエリ ${query} を持つ要求`, async () => {
        const r = await curl(await register(), [
          '-X',
          'POST',
          `https://${destination.host}/v1/x?${query}`,
        ])
        expect(r.headers['x-kurumi-refusal']).toBe('malformed')
        expect(upstream.requests).toHaveLength(0)
      })

    for (const name of [
      'X-HTTP-Method-Override',
      'X-HTTP-Method',
      'X-Method-Override',
      'X-Original-URL',
      'X-Rewrite-URL',
      'X-Forwarded-Path',
      'X-Forwarded-Prefix',
    ])
      test(`${name} を持つ要求`, async () => {
        const r = await curl(await register(), [
          '-X',
          'POST',
          '-H',
          `${name}: DELETE`,
          `https://${destination.host}/v1/x`,
        ])
        expect(r.headers['x-kurumi-refusal']).toBe('malformed')
        expect(upstream.requests).toHaveLength(0)
      })
  })

  test('開いたままの TLS の接続の上でも、書き換えた状態が次の要求から効き、割り当てを外すと tunnel に落ちずに断る', async () => {
    const token = await register()
    const socket = connect(gatewayPort, '127.0.0.1')
    await new Promise<void>((resolve) => {
      socket.once('data', () => resolve())
      socket.write(
        `CONNECT ${destination.host}:${destination.port} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Basic ${btoa(`turn:${token}`)}\r\n\r\n`,
      )
    })
    const tls: TLSSocket = tlsConnect({ socket, servername: destination.host, ca: caPem })
    const agent = new Agent({ keepAlive: true })
    agent.createConnection = () => tls
    const call = () =>
      new Promise<{ status: number; refusal: string | undefined }>((resolve) => {
        httpsRequest({ agent, host: destination.host, path: '/live', method: 'GET' }, (res) => {
          res.resume()
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              refusal: [res.headers['x-kurumi-refusal']].flat()[0],
            }),
          )
        }).end()
      })

    expect(await call()).toEqual({ status: 200, refusal: undefined })
    ports.state.credentials.set('c1', { value: 'ROTATED-VALUE' })
    expect(await call()).toEqual({ status: 200, refusal: undefined })
    expect(upstream.requests.map((q) => q.headers['authorization'])).toEqual([
      `Bearer ${secret}`,
      'Bearer ROTATED-VALUE',
    ])
    ports.state.assignments.splice(0)
    expect(await call()).toEqual({ status: 403, refusal: 'unassigned' })
    expect(upstream.requests).toHaveLength(2)
    expect(ports.seen.at(-1)?.result).toEqual({ outcome: 'refused', refusal: 'unassigned' })
    tls.destroy()
    agent.destroy()
  })

  test('割り当ての無い Agent の宛先は、Credential の付く道に入らず、Egress Policy が断れば 403 になる', async () => {
    ports.state.egress = () => 'deny'
    const r = await curl(await register('stranger'), [`https://${destination.host}/v1/x`])
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('403')
    expect(upstream.requests).toHaveLength(0)
    expect(ports.seen).toEqual([
      {
        entry: expect.objectContaining({ route: 'egress', agent: 'stranger', connectionId: null }),
        result: { outcome: 'refused', refusal: 'egress' },
      },
    ])
  })

  test('上流が応答せずに切ると 502 と unknown を返し、上流に届くのは 1 回だけで、送り直さない', async () => {
    const dropping = fakeUpstream(() => 'hangup')
    const gScope = Scope.makeUnsafe()
    const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
    const gw = await Effect.runPromise(
      startCredentialGateway({
        port: 0,
        ca,
        credentials: new Map(),
        ports,
        upstreams: { 'api.example.test:443': dropping.origin },
        log: () => {},
      }).pipe(Scope.provide(gScope)),
    )
    await Effect.runPromise(gw.register({ token: 'tok-drop', turnId: 99, agent: 'a' }))
    const proc = Bun.spawn(
      ['curl', '-sS', '-i', '--cacert', bundlePath, `https://${destination.host}/drop`],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          HTTPS_PROXY: `http://turn:tok-drop@127.0.0.1:${gw.port}`,
        },
        stdout: 'pipe',
      },
    )
    const out = await new Response(proc.stdout).text()
    await Effect.runPromise(Scope.close(gScope, Exit.void))
    dropping.stop()
    expect(out).toContain('HTTP/1.1 502')
    expect(out).toContain('{"kurumi":{"outcome":"unknown"}}')
    expect(dropping.requests).toHaveLength(1)
    expect(ports.seen.at(-1)?.result).toMatchObject({ outcome: 'unknown' })
  })

  test('絶対形式の request-target は、確かめていない宛先に Credential が届かないよう、上流に届かず断る', async () => {
    const token = await register()
    for (const target of ['http://other.example.test/x', 'https://other.example.test:8443/x?y=1']) {
      const r = await curl(token, ['--request-target', target, `https://${destination.host}/`])
      expect(r.status).toBe(403)
      expect(r.headers['x-kurumi-refusal']).toBe('malformed')
    }
    expect(upstream.requests).toHaveLength(0)
  })

  test('記録の口が失敗したら、送らずに断る', async () => {
    ports.state.failRecords = true
    const r = await get(await register())
    expect(r.status).toBe(403)
    expect(r.headers['x-kurumi-refusal']).toBe('internal')
    expect(upstream.requests).toHaveLength(0)
  })

  test('本文は上流にそのまま届き、記録には大きさと SHA-256 だけが残り、値・トークン・クエリの値・本文は出ない', async () => {
    const token = await register()
    const r = await curl(token, [
      '-X',
      'POST',
      '--data-binary',
      bodyText,
      `https://${destination.host}/v1/post?k=${queryValue}`,
    ])
    expect(r.status).toBe(200)
    expect(upstream.requests[0]?.body).toBe(bodyText)
    expect(ports.seen[0]?.result).toEqual({
      outcome: 'sent',
      status: 200,
      bodyBytes: 19,
      bodySha256: 'f8124d79b8be47afb311136cf253ee22b6fe9ebb8e508df3c9ecc2e8ca2a4e9e',
    })
    const written = JSON.stringify(ports.seen)
    for (const forbidden of [secret, token, queryValue, bodyText])
      expect(written).not.toContain(forbidden)
  })
})
