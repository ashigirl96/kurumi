import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Connection } from '@kurumi/connections/model'
import { Effect, Exit, Scope } from 'effect'

import { ensureCa } from './ca.ts'
import { maxBody } from './connector-call.ts'
import { type CredentialGateway, startCredentialGateway } from './gateway.ts'
import type {
  Call,
  CallSpec,
  CheckOwner,
  EntranceHandler,
  RefusalKind,
  Reply,
  Seen,
} from './request.ts'
import { fakeUpstream, memoryPorts } from './testing.ts'

const secret = 'SECRET-VALUE-FOR-TESTS'

const connection: Connection = {
  id: 'c1',
  name: 'gh',
  service: 'api.example.test',
  account: null,
  model: false,
  state: 'usable',
  destinations: [
    {
      host: 'api.example.test',
      port: 443,
      attach: { kind: 'header', header: 'authorization', format: 'Bearer {value}' },
    },
  ],
  routes: {
    connector: {
      connector: { name: 'github', origin: 'shipped' },
      declaration: 'x',
      targets: {
        api: {
          host: 'api.example.test',
          port: 443,
          basePath: '/',
          methods: ['GET', 'POST'],
          headers: ['x-api-version'],
        },
      },
    },
  },
  verify: null,
}

const spec: CallSpec = {
  connectionId: 'c1',
  connector: { name: 'github', origin: 'shipped' },
  action: 'github.repository.get',
}

type Driven = {
  readonly replies: readonly Reply[]
  readonly seen: Seen
  /** 呼び出しを閉じた後の `submit` の答え */
  readonly afterClose: Reply | undefined
  readonly callId: string
}

/** 台帳どおりに `openCall` して `submit` する入口。本物の Host の入口（`apps/host/src/entrance.ts`）の代わり */
const entrance: EntranceHandler = async (ctx, req, res) => {
  const text = await new Promise<string>((resolve) => {
    let received = ''
    req.on('data', (chunk) => void (received += chunk))
    req.on('end', () => resolve(received))
  })
  const body: { requests: unknown[]; spec?: CallSpec } = JSON.parse(text)
  const opened = await Effect.runPromise(ctx.openCall(body.spec ?? spec).pipe(Effect.result))
  if (opened._tag === 'Failure') {
    res.end(JSON.stringify({ refusal: opened.failure }))
    return
  }
  const call: Call = opened.success
  const replies: Reply[] = []
  for (const raw of body.requests) replies.push(await Effect.runPromise(call.submit(raw)))
  const seen = await Effect.runPromise(call.seen)
  await Effect.runPromise(call.close)
  const afterClose = await Effect.runPromise(
    call.submit({ target: 'api', method: 'GET', path: 'x', headers: {} }),
  )
  res.end(JSON.stringify({ replies, seen, afterClose, callId: call.id } satisfies Driven))
}

const dir = mkdtempSync(join(tmpdir(), 'kurumi-connector-call-test-'))
const scope = Scope.makeUnsafe()
const upstream = fakeUpstream()
const ports = memoryPorts({
  connections: [connection],
  credentials: { c1: { value: secret } },
  assignments: [{ agent: 'a', connectionId: 'c1' }],
})
const pristine = structuredClone({ ...ports.state, egress: undefined })

let gatewayPort = 0
let counter = 0
let credentialGateway: CredentialGateway
let register: (agent?: string) => Promise<string>
let revoke: (token: string) => Promise<void>
let finalized: string[] = []
let entranceFinalizer = false

beforeAll(async () => {
  const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
  const gateway = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      ports,
      upstreams: { 'api.example.test:443': upstream.origin },
      callTimeoutMs: 400,
      entrance: async (ctx, req, res) => {
        if (entranceFinalizer)
          await Effect.runPromise(
            Scope.addFinalizer(
              ctx.scope,
              Effect.sync(() => void finalized.push(ctx.turn.token)),
            ),
          )
        return entrance(ctx, req, res)
      },
      log: () => {},
    }).pipe(Scope.provide(scope)),
  )
  credentialGateway = gateway
  gatewayPort = gateway.port
  register = async (agent = 'a') => {
    const token = `tok-${(counter += 1)}`
    await Effect.runPromise(gateway.register({ token, turnId: counter, agent }))
    return token
  }
  revoke = (token) => Effect.runPromise(gateway.revoke(token))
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
  ports.state.assignments.splice(0, ports.state.assignments.length, ...pristine.assignments)
  finalized = []
  entranceFinalizer = false
})

const drive = async (token: string, requests: unknown[], over: object = {}): Promise<Driven> => {
  const response = await fetch('http://kurumi.invalid/v1/call', {
    method: 'POST',
    body: JSON.stringify({ requests, ...over }),
    proxy: `http://kurumi:${token}@127.0.0.1:${gatewayPort}`,
  })
  const out: Driven = JSON.parse(await response.text())
  return out
}

const get = (path: string, extra: object = {}) => ({
  target: 'api',
  method: 'GET',
  path,
  headers: { Accept: 'application/json' },
  ...extra,
})

describe('connector route', () => {
  test('builds the request itself, with the credential, and sends it once', async () => {
    const token = await register()
    const out = await drive(token, [
      get('repos/o/r?x=1', { headers: { Accept: 'application/json', 'X-API-Version': '1' } }),
    ])
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]).toMatchObject({ method: 'GET', path: '/repos/o/r', query: '?x=1' })
    expect(upstream.requests[0]?.headers).toMatchObject({
      authorization: `Bearer ${secret}`,
      accept: 'application/json',
      'x-api-version': '1',
      'user-agent': 'kurumi',
    })
    expect(out.replies[0]).toMatchObject({ kind: 'response', status: 200 })
    expect(out.seen).toEqual({ sent: 1, refused: [], unknown: 0 })
    expect(ports.seen).toHaveLength(1)
    expect(ports.seen[0]?.entry).toMatchObject({
      route: 'connector',
      host: 'api.example.test',
      method: 'GET',
      path: '/repos/o/r',
      queryNames: ['x'],
      labels: { connector: 'github', action: 'github.repository.get' },
    })
    expect(ports.seen[0]?.result).toMatchObject({ outcome: 'sent', status: 200 })
  })

  const base64OverLimit = 'A'.repeat(Math.ceil((maxBody + 3) / 3) * 4 + 4)
  const refusals: readonly (readonly [string, unknown, RefusalKind, string?])[] = [
    ['an alias that was not verified', get('x', { target: 'upload' }), 'destination'],
    [
      'a field it does not know',
      get('x', { destination: 'evil.example' }),
      'malformed',
      'Connector の要求に書ける欄は target・method・path・headers・body64・retry だけ。欄 destination を消す。',
    ],
    [
      'a target that is not a string',
      get('x', { target: 1 }),
      'malformed',
      'Connector の要求の target には、宛先の別名を文字列で書く。',
    ],
    [
      'a header it did not allow',
      get('x', { headers: { Authorization: 'Bearer mine' } }),
      'malformed',
      'Connector の要求に書けるヘッダーは accept・content-type・x-api-version だけ。ヘッダー authorization を消す（Credential は Kurumi が付ける）。',
    ],
    [
      'a header in two spellings',
      get('x', { headers: { accept: 'a', Accept: 'b' } }),
      'malformed',
      'Connector の要求のヘッダー accept が 2 回ある。1 つにまとめる。',
    ],
    [
      'a header value with a control character',
      get('x', { headers: { Accept: 'a\nb' } }),
      'malformed',
      'Connector の要求のヘッダーは、名前を空白の無い ASCII で、値を制御文字の無い文字列で書く。',
    ],
    [
      'headers that are not a table',
      get('x', { headers: ['Accept'] }),
      'malformed',
      'Connector の要求の headers は、ヘッダーの名前から値への表（JSON のオブジェクト）で書く。',
    ],
    ['a method the target does not take', get('x', { method: 'DELETE' }), 'destination'],
    [
      'a method spelled in lower case',
      get('x', { method: 'get' }),
      'malformed',
      'Connector の要求の method は GET や POST のように大文字の標準の綴りで書く。',
    ],
    [
      'an absolute path',
      get('/x'),
      'malformed',
      'Connector の要求の path は、宛先の basePath（/）に続く部分を、先頭の / を外して書く。',
    ],
    ['a path with ..', get('a/../b'), 'malformed'],
    ['a path with an encoded slash', get('a%2fb'), 'malformed'],
    [
      'a body on GET',
      get('x', { body64: Buffer.from('hi').toString('base64') }),
      'malformed',
      'GET の要求は本文を付けずに送る。body64 を消す。',
    ],
    [
      'a body that is not base64',
      get('x', { method: 'POST', body64: 'not base64!' }),
      'malformed',
      'Connector の要求の body64 には、本文を base64 で書く。',
    ],
    [
      'a body over the limit',
      get('x', { method: 'POST', body64: base64OverLimit }),
      'malformed',
      'Connector の要求の本文は 8 MiB までにする。',
    ],
    [
      'a retry value it does not know',
      get('x', { retry: 'always' }),
      'malformed',
      'Connector の要求の retry は never だけを書くか、欄ごと省く。',
    ],
    [
      'a request that is not an object',
      'GET /x',
      'malformed',
      'Connector の要求は、JSON のオブジェクトで書く。',
    ],
  ]
  for (const [name, raw, kind, message] of refusals)
    test(`refuses ${name} without sending, and says why`, async () => {
      const token = await register()
      const out = await drive(token, [raw])
      expect(upstream.requests).toHaveLength(0)
      expect(out.replies[0]).toMatchObject({ kind: 'refused', refusal: { kind } })
      if (message) expect(out.replies[0]).toMatchObject({ refusal: { message } })
      expect(out.seen.refused.map((r) => r.kind)).toEqual([kind])
      expect(ports.seen).toHaveLength(1)
      expect(ports.seen[0]?.result).toMatchObject({ outcome: 'refused', refusal: kind })
      expect(ports.seen[0]?.entry.labels).toEqual({
        connector: 'github',
        action: 'github.repository.get',
      })
    })

  for (const decision of ['deny', 'ask'] as const)
    test(`does not send a request the rule decides to ${decision}`, async () => {
      ports.state.assignments.splice(0, 1, {
        agent: 'a',
        connectionId: 'c1',
        rules: [{ decision, method: 'GET', path: '/repos/**' }],
      })
      const token = await register()
      const out = await drive(token, [get('repos/o/r')])
      expect(upstream.requests).toHaveLength(0)
      expect(out.replies[0]).toMatchObject({
        kind: 'refused',
        refusal: { kind: decision === 'deny' ? 'denied' : 'approval-required' },
      })
    })

  test('refuses a connection the agent is not assigned', async () => {
    const token = await register('other')
    const out = await drive(token, [get('repos/o/r')])
    expect(upstream.requests).toHaveLength(0)
    expect(out.replies[0]).toMatchObject({ kind: 'refused', refusal: { kind: 'unassigned' } })
  })

  test('refuses a request after the call is closed', async () => {
    const token = await register()
    const out = await drive(token, [])
    expect(upstream.requests).toHaveLength(0)
    expect(out.afterClose).toMatchObject({ kind: 'refused', refusal: { kind: 'malformed' } })
    expect(ports.seen).toHaveLength(0)
  })

  test('a call id the host did not make belongs to no call', async () => {
    const token = await register()
    const a = await drive(token, [])
    const b = await drive(token, [])
    expect(a.callId).not.toBe(b.callId)
    expect(a.callId).toMatch(/^[0-9a-f-]{36}$/)
  })

  test('says the result is unknown when the upstream does not answer, and does not retry', async () => {
    const slow = fakeUpstream(() => new Promise<Response>(() => {}))
    const gone = fakeUpstream(() => 'hangup')
    try {
      for (const target of [slow, gone]) {
        upstream.requests.length = 0
        ports.seen.length = 0
        const { startCredentialGateway: start } = await import('./gateway.ts')
        const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
        const local = Scope.makeUnsafe()
        const gateway = await Effect.runPromise(
          start({
            port: 0,
            ca,
            ports,
            upstreams: { 'api.example.test:443': target.origin },
            callTimeoutMs: 400,
            entrance,
            log: () => {},
          }).pipe(Scope.provide(local)),
        )
        const token = `local-${counter++}`
        await Effect.runPromise(gateway.register({ token, turnId: 99, agent: 'a' }))
        const response = await fetch('http://kurumi.invalid/v1/call', {
          method: 'POST',
          body: JSON.stringify({ requests: [get('repos/o/r')] }),
          proxy: `http://kurumi:${token}@127.0.0.1:${gateway.port}`,
        })
        const out: Driven = JSON.parse(await response.text())
        expect(out.replies[0]).toEqual({ kind: 'unknown' })
        expect(out.seen).toEqual({ sent: 0, refused: [], unknown: 1 })
        expect(target.requests).toHaveLength(1)
        expect(ports.seen[0]?.result?.outcome).toBe('unknown')
        await Effect.runPromise(Scope.close(local, Exit.void))
      }
    } finally {
      slow.stop()
      gone.stop()
    }
  })

  test('closes the turn scope after the turn is revoked', async () => {
    entranceFinalizer = true
    const token = await register()
    await drive(token, [])
    expect(finalized).toEqual([])
    await revoke(token)
    expect(finalized).toEqual([token])
  })

  test('does not answer a turn that is not registered', async () => {
    const response = await fetch('http://kurumi.invalid/v1/call', {
      method: 'POST',
      body: '{}',
      proxy: `http://kurumi:nobody@127.0.0.1:${gatewayPort}`,
    })
    expect(response.status).toBe(407)
  })

  test('records never carry the credential', async () => {
    const token = await register()
    await drive(token, [get('repos/o/r')])
    expect(JSON.stringify(ports.seen)).not.toContain(secret)
  })
})

const opened = async (owner: CheckOwner) => {
  const token = `tok-${(counter += 1)}`
  const context = await Effect.runPromise(
    credentialGateway.registerCheck({ token, agent: 'a', owner }),
  )
  return { token, call: await Effect.runPromise(context.openCall(spec)) }
}
const submit = (call: Call, request: unknown) => Effect.runPromise(call.submit(request))
describe('a registration without a turn', () => {
  const post = {
    target: 'api',
    method: 'POST',
    path: 'issues',
    headers: { 'content-type': 'application/json' },
    body64: Buffer.from('{"title":"x"}').toString('base64'),
  }
  const allowPost = [
    {
      agent: 'a',
      connectionId: 'c1',
      defaultDecision: 'deny',
      rules: [
        { decision: 'allow', method: 'GET', path: '/**' },
        { decision: 'allow', method: 'POST', path: '/issues' },
      ],
    },
  ] as const

  test('an occurrence records its requests under occurrenceId and no turnId', async () => {
    const { call } = await opened({ kind: 'occurrence', occurrenceId: 7 })
    expect(await submit(call, get('repos/o/r'))).toMatchObject({ kind: 'response', status: 200 })
    expect(upstream.requests).toHaveLength(1)
    expect(ports.seen[0]?.entry.occurrenceId).toBe(7)
    expect(ports.seen[0]?.entry.turnId).toBeUndefined()
    expect(ports.seen[0]?.result).toMatchObject({ outcome: 'sent', status: 200 })
  })

  test('revoking the token closes the calls that were opened without HTTP', async () => {
    const { token, call } = await opened({ kind: 'occurrence', occurrenceId: 8 })
    await revoke(token)
    expect(await submit(call, get('repos/o/r'))).toMatchObject({
      kind: 'refused',
      refusal: { kind: 'malformed' },
    })
    expect(upstream.requests).toHaveLength(0)
  })

  describe('a trial', () => {
    beforeEach(() => ports.state.assignments.splice(0, 1, ...allowPost))

    test('sends a GET, and refuses a POST that the rule allows without sending it', async () => {
      const { call } = await opened({ kind: 'trial', turnId: 5 })
      expect(await submit(call, get('repos/o/r'))).toMatchObject({ kind: 'response', status: 200 })
      expect(await submit(call, post)).toMatchObject({
        kind: 'refused',
        refusal: { kind: 'trial-write' },
      })
      expect(upstream.requests.map((r) => r.method)).toEqual(['GET'])
      expect(ports.seen.map((r) => [r.entry.turnId, r.entry.method, r.entry.decision])).toEqual([
        [5, 'GET', 'allow'],
        [5, 'POST', 'allow'],
      ])
      expect(ports.seen[1]?.result).toEqual({ outcome: 'refused', refusal: 'trial-write' })
      expect(await Effect.runPromise(call.seen)).toMatchObject({ sent: 1, unknown: 0 })
    })

    test('refuses by the rule first when the rule does not allow the write', async () => {
      const { call } = await opened({ kind: 'trial', turnId: 5 })
      expect(await submit(call, { ...post, path: 'other' })).toMatchObject({
        kind: 'refused',
        refusal: { kind: 'denied' },
      })
    })

    test('still asks for approval before it refuses the write, so a non-interactive trial says approval-required', async () => {
      ports.state.assignments.splice(0, 1, {
        agent: 'a',
        connectionId: 'c1',
        defaultDecision: 'ask',
      })
      const { call } = await opened({ kind: 'trial', turnId: 5 })
      expect(await submit(call, post)).toMatchObject({
        kind: 'refused',
        refusal: { kind: 'approval-required' },
      })
    })

    test('an occurrence sends the same POST that a trial refuses', async () => {
      const { call } = await opened({ kind: 'occurrence', occurrenceId: 9 })
      expect(await submit(call, post)).toMatchObject({ kind: 'response', status: 200 })
      expect(upstream.requests.map((r) => r.method)).toEqual(['POST'])
    })
  })
})
