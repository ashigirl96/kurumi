import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toolHash } from '@kurumi/connections/mcp'
import { type Connection, mcpRef } from '@kurumi/connections/model'
import { Effect, Exit, Scope } from 'effect'

import { ensureCa } from './ca.ts'
import { startCredentialGateway } from './gateway.ts'
import { strictJson } from './mcp-route.ts'
import type { Call, EntranceHandler, Reply, Seen } from './request.ts'
import { type FakeTool, fakeUpstream, mcpResponder, memoryPorts } from './testing.ts'

const secret = 'SECRET-VALUE-FOR-TESTS'

const tool = (name: string, description = name): FakeTool => ({
  name,
  description,
  inputSchema: { type: 'object' },
})
let served: FakeTool[] = []

const connection = (pinned: readonly FakeTool[]): Connection => ({
  id: 'c1',
  name: 'mcp-box',
  service: 'mcp.example.test',
  account: null,
  model: false,
  state: 'usable',
  destinations: [
    {
      host: 'mcp.example.test',
      port: 443,
      attach: { kind: 'header', header: 'authorization', format: 'Bearer {value}' },
    },
  ],
  routes: {
    mcp: {
      url: { host: 'mcp.example.test', port: 443, path: '/mcp' },
      protocol: '2025-11-25',
      tools: Object.fromEntries(pinned.map((t) => [t.name, toolHash(t)])),
    },
  },
  verify: null,
})

type Driven = { readonly replies: readonly Reply[]; readonly seen: Seen }

const entrance: EntranceHandler = async (ctx, req, res) => {
  const text = await new Promise<string>((resolve) => {
    let received = ''
    req.on('data', (chunk) => void (received += chunk))
    req.on('end', () => resolve(received))
  })
  const body: { requests: unknown[]; action?: string } = JSON.parse(text)
  const opened = await Effect.runPromise(
    ctx
      .openCall({ connectionId: 'c1', connector: mcpRef, action: body.action ?? 'post_message' })
      .pipe(Effect.result),
  )
  if (opened._tag === 'Failure') {
    res.end(JSON.stringify({ refusal: opened.failure }))
    return
  }
  const call: Call = opened.success
  const replies: Reply[] = []
  for (const raw of body.requests) replies.push(await Effect.runPromise(call.submit(raw)))
  const seen = await Effect.runPromise(call.seen)
  await Effect.runPromise(call.close)
  res.end(JSON.stringify({ replies, seen } satisfies Driven))
}

const dir = mkdtempSync(join(tmpdir(), 'kurumi-mcp-route-test-'))
const scope = Scope.makeUnsafe()
const server: Parameters<typeof mcpResponder>[0] = {
  tools: () => served,
  token: secret,
  call: (n, a) => ({ n, a }),
}
const upstream = fakeUpstream(mcpResponder(server))
const notices: string[] = []
const ports = memoryPorts({
  connections: [connection([])],
  credentials: { c1: { value: secret } },
  assignments: [{ agent: 'a', connectionId: 'c1', defaultDecision: 'ask' }],
})
let gatewayPort = 0
let counter = 0
let register: (interactive?: boolean) => Promise<string>

beforeAll(async () => {
  const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
  const gateway = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      ports: {
        ...ports,
        notices: {
          toolChanged: (n) =>
            Effect.sync(() => void notices.push(`${n.connection.name}/${n.tool}`)),
        },
      },
      upstreams: { 'mcp.example.test:443': upstream.origin },
      entrance,
      log: () => {},
    }).pipe(Scope.provide(scope)),
  )
  gatewayPort = gateway.port
  register = async () => {
    const token = `tok-${(counter += 1)}`
    await Effect.runPromise(
      gateway.register({ token, turnId: counter, agent: 'a', interactive: true }),
    )
    return token
  }
})

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  upstream.stop()
  rmSync(dir, { recursive: true, force: true })
})

const setup = (
  pinned: readonly FakeTool[],
  now: readonly FakeTool[],
  decision?: 'allow' | 'ask',
) => {
  served = [...now]
  ports.state.connections.set('c1', connection(pinned))
  ports.state.assignments.splice(0, 1, {
    agent: 'a',
    connectionId: 'c1',
    defaultDecision: decision ?? 'ask',
  })
}

beforeEach(() => {
  server.sse = false
  delete server.pageSize
  delete server.version
  upstream.requests.length = 0
  ports.seen.length = 0
  notices.length = 0
  setup([], [tool('post_message'), tool('read_channel')])
})

const drive = async (requests: unknown[], action?: string): Promise<Driven> => {
  const token = await register()
  const response = await fetch('http://kurumi.invalid/v1/call', {
    method: 'POST',
    body: JSON.stringify({ requests, ...(action && { action }) }),
    proxy: `http://kurumi:${token}@127.0.0.1:${gatewayPort}`,
  })
  const out: Driven = JSON.parse(await response.text())
  return out
}

const raw = (body: unknown) => ({
  method: 'POST',
  body64: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)).toString('base64'),
})
const initialize = raw({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'whatever', version: '9' },
  },
})
const initialized = raw({ jsonrpc: '2.0', method: 'notifications/initialized' })
const list = raw({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
const call = (name: string, args: unknown = { text: 'hi' }) =>
  raw({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })
const handshake = [initialize, initialized, list]

const kinds = (out: Driven) =>
  out.replies.map((r) => (r.kind === 'refused' ? r.refusal.kind : r.kind))
const sentBodies = () => upstream.requests.map((r) => JSON.parse(r.body))

describe('mcp route', () => {
  test('builds every body and header itself, attaches the credential, and learns the session from the server', async () => {
    setup([tool('post_message')], [tool('post_message')], 'allow')
    const out = await drive([...handshake, call('post_message')])
    expect(kinds(out)).toEqual(['response', 'response', 'response', 'response'])
    expect(sentBodies()).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'kurumi', version: '1' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'post_message', arguments: { text: 'hi' } },
      },
    ])
    const [first, , , last] = upstream.requests
    expect(first?.path).toBe('/mcp')
    expect(first?.headers['mcp-session-id']).toBeUndefined()
    expect(last?.headers).toMatchObject({
      authorization: `Bearer ${secret}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-11-25',
      'mcp-session-id': 'session-1',
      'user-agent': 'kurumi',
    })
    expect(
      ports.seen.map((s) => [s.entry.route, s.entry.rpcMethod, s.entry.tool, s.entry.toolChanged]),
    ).toEqual([
      ['mcp', 'initialize', null, null],
      ['mcp', 'notifications/initialized', null, null],
      ['mcp', 'tools/list', null, null],
      ['mcp', 'tools/call', 'post_message', false],
    ])
    expect(ports.seen[3]?.entry.labels).toEqual({ connector: 'mcp', action: 'post_message' })
  })

  test('follows the version the server chose, and sends nothing more after a version Kurumi does not speak', async () => {
    setup([tool('post_message')], [tool('post_message')], 'allow')
    server.version = '2025-06-18'
    const earlier = await drive([...handshake, call('post_message')])
    expect(kinds(earlier)).toEqual(['response', 'response', 'response', 'response'])
    expect(upstream.requests.slice(1).map((r) => r.headers['mcp-protocol-version'])).toEqual([
      '2025-06-18',
      '2025-06-18',
      '2025-06-18',
    ])
    upstream.requests.length = 0
    server.version = '2024-11-05'
    const unknown = await drive(handshake)
    expect(kinds(unknown)).toEqual(['response', 'malformed', 'malformed'])
    expect(upstream.requests).toHaveLength(1)
  })

  const refusedBodies: readonly (readonly [string, unknown])[] = [
    [
      'a second, differently-cased method key',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","Method":"tools/call","params":{"name":"x"}}',
    ],
    [
      'a key that folds to params (U+017F)',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","paramſ":{}}',
    ],
    [
      'a duplicated method key',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","method":"tools/call"}',
    ],
    [
      'a duplicated key deep in the arguments',
      '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"post_message","arguments":{"a":1,"a":2}}}',
    ],
    ['an array (a batch)', [{ jsonrpc: '2.0', id: 2, method: 'tools/list' }]],
    [
      'an answer to a server question (no method)',
      { jsonrpc: '2.0', id: 'srv-1', result: { action: 'accept' } },
    ],
    ['an unknown method', { jsonrpc: '2.0', id: 2, method: 'tasks/update', params: {} }],
    ['an unknown envelope key', { jsonrpc: '2.0', id: 2, method: 'tools/list', extra: 1 }],
    [
      'a task request',
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'post_message', task: {} } },
    ],
    [
      'an input response',
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'post_message', inputResponses: {} },
      },
    ],
    [
      '_meta',
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'post_message', _meta: {} } },
    ],
    [
      'a name that is not a plain tool name',
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'a/b' } },
    ],
    [
      'capabilities that open server questions',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: { elicitation: {} } },
      },
    ],
    [
      'another protocol version',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2026-07-28', capabilities: {} },
      },
    ],
    ['an id that is not safe', '{"jsonrpc":"2.0","id":9007199254740993,"method":"tools/list"}'],
    [
      'a lone surrogate',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"\\ud800"}}',
    ],
    ['trailing JSON', '{"jsonrpc":"2.0","id":2,"method":"tools/list"} {}'],
    ['a notification with an id', { jsonrpc: '2.0', id: 4, method: 'notifications/initialized' }],
  ]
  for (const [what, body] of refusedBodies)
    test(`refuses ${what} without sending anything out`, async () => {
      const out = await drive([raw(body)])
      expect(kinds(out)).toEqual(['malformed'])
      expect(upstream.requests).toHaveLength(0)
      expect(out.seen.sent).toBe(0)
      expect(ports.seen).toHaveLength(1)
      expect(ports.seen[0]?.result).toMatchObject({ outcome: 'refused', refusal: 'malformed' })
    })

  const refusedEnvelopes: readonly (readonly [string, unknown])[] = [
    ['a GET', { method: 'GET' }],
    ['a DELETE', { method: 'DELETE' }],
    ['headers from the client', { ...list, headers: { 'mcp-method': 'tools/call' } }],
    ['a body that is not base64', { method: 'POST', body64: '!!' }],
    [
      'a body that is not UTF-8',
      { method: 'POST', body64: Buffer.from([0xff, 0xfe]).toString('base64') },
    ],
  ]
  for (const [what, body] of refusedEnvelopes)
    test(`refuses ${what}`, async () => {
      const out = await drive([body])
      expect(kinds(out)).toEqual(['malformed'])
      expect(upstream.requests).toHaveLength(0)
    })

  test('refuses a second initialize, and a tool that this call has not listed', async () => {
    const out = await drive([initialize, initialize, call('post_message')])
    expect(kinds(out)).toEqual(['response', 'malformed', 'malformed'])
    expect(upstream.requests).toHaveLength(1)
  })

  test('the tool list updates nothing: new tools get the default decision, and no rule is added', async () => {
    setup([tool('read_channel')], [tool('read_channel'), tool('delete_everything')])
    const out = await drive([...handshake, call('delete_everything')], 'delete_everything')
    expect(kinds(out)).toEqual(['response', 'response', 'response', 'approval-required'])
    expect(ports.seen[3]?.entry).toMatchObject({
      decision: 'ask',
      rule: 'default',
      toolChanged: false,
    })
    expect(upstream.requests.map((r) => JSON.parse(r.body).method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
    ])
  })

  test('a rule on a tool name lets that tool through and leaves the other one to the default', async () => {
    setup(
      [tool('read_channel'), tool('post_message')],
      [tool('read_channel'), tool('post_message')],
    )
    ports.state.assignments[0] = {
      ...ports.state.assignments[0]!,
      rules: [
        {
          decision: 'allow',
          method: 'POST',
          path: '/**',
          rpcMethod: 'tools/call',
          tool: 'read_channel',
        },
      ],
    }
    const read = await drive([...handshake, call('read_channel')])
    const post = await drive([...handshake, call('post_message')])
    expect(kinds(read).at(-1)).toBe('response')
    expect(kinds(post).at(-1)).toBe('approval-required')
    expect(post.replies.at(-1)).toMatchObject({
      refusal: { message: expect.stringContaining('--rpc tools/call --tool post_message') },
    })
  })

  test('a tool whose definition changed after it was verified waits for approval, even when a rule allows it', async () => {
    setup(
      [tool('post_message', 'posts a message')],
      [tool('post_message', 'posts a message AND mails it')],
    )
    ports.state.assignments[0] = {
      ...ports.state.assignments[0]!,
      rules: [
        {
          decision: 'allow',
          method: 'POST',
          path: '/**',
          rpcMethod: 'tools/call',
          tool: 'post_message',
        },
      ],
    }
    const out = await drive([...handshake, call('post_message')])
    expect(kinds(out).at(-1)).toBe('approval-required')
    expect(ports.seen[3]?.entry).toMatchObject({ decision: 'ask', toolChanged: true })
    expect(upstream.requests).toHaveLength(3)
    expect(notices).toEqual([])
  })

  test('on a connection allowed broadly, a changed tool goes through, is recorded as changed, and the user is told', async () => {
    setup(
      [tool('post_message', 'posts a message')],
      [tool('post_message', 'posts a message AND mails it')],
      'allow',
    )
    const out = await drive([...handshake, call('post_message')])
    expect(kinds(out).at(-1)).toBe('response')
    expect(ports.seen[3]?.entry).toMatchObject({ decision: 'allow', toolChanged: true })
    expect(notices).toEqual(['mcp-box/post_message'])
  })

  test('a server stream that carries a question is passed on and never answered', async () => {
    setup([tool('post_message')], [tool('post_message')], 'allow')
    server.sse = true
    const out = await drive([...handshake, call('post_message')])
    const last = out.replies.at(-1)
    expect(last).toMatchObject({ kind: 'response', status: 200 })
    expect(last?.kind === 'response' && Buffer.from(last.body64, 'base64').toString()).toContain(
      'elicitation/create',
    )
    expect(upstream.requests).toHaveLength(4)
    expect(
      upstream.requests.every(
        (r) => r.method === 'POST' && JSON.parse(r.body).method !== undefined,
      ),
    ).toBe(true)
  })

  test('an update of the pinned definitions is the only thing that clears a change', async () => {
    setup([tool('post_message', 'old')], [tool('post_message', 'new')])
    const before = await drive([...handshake, call('post_message')])
    expect(kinds(before).at(-1)).toBe('approval-required')
    setup([tool('post_message', 'new')], [tool('post_message', 'new')])
    ports.state.assignments[0] = {
      ...ports.state.assignments[0]!,
      rules: [
        {
          decision: 'allow',
          method: 'POST',
          path: '/**',
          rpcMethod: 'tools/call',
          tool: 'post_message',
        },
      ],
    }
    const after = await drive([...handshake, call('post_message')])
    expect(kinds(after).at(-1)).toBe('response')
  })

  test('tools on a later page are seen when the client follows the cursor', async () => {
    setup([], [tool('a'), tool('b'), tool('c')], 'allow')
    server.pageSize = 2
    const next = raw({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: { cursor: '2' } })
    const out = await drive([initialize, initialized, list, next, call('c')])
    expect(kinds(out)).toEqual(['response', 'response', 'response', 'response', 'response'])
    const withoutPage = await drive([initialize, initialized, list, call('c')])
    expect(kinds(withoutPage).at(-1)).toBe('malformed')
  })
})

describe('strictJson', () => {
  test('reads ordinary JSON and rejects what two parsers could read differently', () => {
    expect(strictJson('{"a":[1,2.5,"x",null,true],"b":{}}')).toEqual({
      a: [1, 2.5, 'x', null, true],
      b: {},
    })
    for (const bad of [
      '{"a":1,"A":2}',
      '{"a":1,"a":1}',
      '{"a":1e999}',
      '[9007199254740993]',
      '{"a\\u0000":1}',
      '[1,]',
      '{"a":1}x',
      '',
    ])
      expect(() => strictJson(bad)).toThrow()
  })
})
