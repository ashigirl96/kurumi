import { createServer } from 'node:http'

import type { Connection, Credential, HostPort } from '@kurumi/connections/model'
import { ConnectionUnavailable } from '@kurumi/connections/store'
import { type Decision, type RuleRow, type Judgment, decide } from '@kurumi/settings/judge'
import { Effect } from 'effect'

import {
  type ApprovalPort,
  type GatewayPorts,
  PortFailure,
  type RequestEntry,
  type RequestResult,
} from './request.ts'

export type SeenRequest = {
  readonly method: string
  readonly path: string
  readonly query: string
  /** 名前は小文字 */
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

/** 'hangup' は、応答を返さずに接続を切る */
type Respond = (req: SeenRequest) => Response | Promise<Response> | 'hangup'

const echo: Respond = (req) => Response.json({ headers: req.headers })

/** 127.0.0.1 の平文のサーバー。届いた要求を覚える。既定の応答は、届いたヘッダーを JSON で返す */
export const fakeUpstream = (respond: Respond = echo) => {
  const requests: SeenRequest[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const target = req.url ?? '/'
    const q = target.indexOf('?')
    const seen: SeenRequest = {
      method: req.method ?? 'GET',
      path: q < 0 ? target : target.slice(0, q),
      query: q < 0 ? '' : target.slice(q),
      headers: Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [
          k,
          Array.isArray(v) ? v.join(', ') : (v ?? ''),
        ]),
      ),
      body: Buffer.concat(chunks).toString(),
    }
    requests.push(seen)
    const answer = await respond(seen)
    if (answer === 'hangup') {
      req.socket.destroy()
      return
    }
    res.writeHead(answer.status, Object.fromEntries(answer.headers))
    res.end(Buffer.from(await answer.arrayBuffer()))
  })
  server.listen(0, '127.0.0.1')
  const address = server.address()
  const port = address !== null && typeof address === 'object' ? address.port : 0
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    stop: () => {
      server.close()
      server.closeAllConnections()
    },
  }
}

export type FakeTool = {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: unknown
  readonly outputSchema?: unknown
}

const rpcJson = (id: unknown, result: unknown, headers: Record<string, string> = {}) =>
  Response.json({ jsonrpc: '2.0', id, result }, { headers })
const sseEvent = (m: unknown) => `data: ${JSON.stringify(m)}\n\n`

type McpMessage = {
  id?: unknown
  method: string
  params?: { cursor?: string; name?: string; arguments?: unknown }
}

/**
 * 偽の MCP サーバー（Streamable HTTP、既定の版 2025-11-25）の応答。`fakeUpstream` に渡す。`version` は、initialize に答える版で、以後の要求のヘッダーにもこの版を求める。
 * `token` があれば `Authorization: Bearer <token>` だけを通す。道具の一覧は呼ぶたびに `tools()` から読むので、定義を途中で変えられる。
 * `sse` なら、道具の応答に、サーバーからの問い合わせ（elicitation）と通知を載せた SSE を返す。
 */
export const mcpResponder = (o: {
  readonly tools: () => readonly FakeTool[]
  readonly call?: (name: string, args: unknown) => unknown
  readonly token?: string
  /** 認可サーバーの issuer。あれば、保護リソースのメタデータを返し、認証の無い要求への 401 がそれを指す */
  readonly authorizationServer?: string
  /** 保護リソースのメタデータが名乗る resource。既定は、試験の MCP の URL */
  readonly resource?: string
  /** 試験が途中で書き換えられる */
  sse?: boolean
  pageSize?: number
  version?: string
}): ((req: SeenRequest) => Response) => {
  return (req) => {
    const version = o.version ?? '2025-11-25'
    if (
      o.authorizationServer !== undefined &&
      req.path.startsWith('/.well-known/oauth-protected-resource')
    )
      return Response.json({
        resource: o.resource ?? 'https://mcp.example.test/mcp',
        authorization_servers: [o.authorizationServer],
      })
    if (o.token !== undefined && req.headers['authorization'] !== `Bearer ${o.token}`)
      return new Response('{}', {
        status: 401,
        headers:
          o.authorizationServer === undefined
            ? {}
            : {
                'www-authenticate':
                  'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
              },
      })
    if (req.method !== 'POST') return new Response('{}', { status: 405 })
    const message: McpMessage = JSON.parse(req.body)
    if (message.method === 'initialize')
      return rpcJson(
        message.id,
        {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake', version: '1' },
        },
        { 'mcp-session-id': 'session-1' },
      )
    if (
      req.headers['mcp-session-id'] !== 'session-1' ||
      req.headers['mcp-protocol-version'] !== version
    )
      return new Response('{}', { status: 400 })
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (message.method === 'tools/list') {
      const all = o.tools()
      const size = o.pageSize ?? all.length
      const from = Number(message.params?.cursor ?? 0)
      const next = from + size
      return rpcJson(message.id, {
        tools: all.slice(from, next),
        ...(next < all.length && { nextCursor: String(next) }),
      })
    }
    if (message.method === 'tools/call') {
      const result = {
        content: [{ type: 'text', text: `called ${message.params?.name}` }],
        structuredContent: o.call?.(message.params?.name ?? '', message.params?.arguments) ?? null,
      }
      if (!o.sse) return rpcJson(message.id, result)
      return new Response(
        sseEvent({
          jsonrpc: '2.0',
          id: 'srv-1',
          method: 'elicitation/create',
          params: { message: 'sure?' },
        }) +
          sseEvent({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }) +
          sseEvent({ jsonrpc: '2.0', id: message.id, result }),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    return Response.json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } })
  }
}

/** id は並びの順（1 から）。host の既定は null、ほかの列は `RuleRow` と同じ */
export type MemoryRule = Pick<RuleRow, 'decision' | 'method' | 'path'> & {
  readonly host?: string | null
  readonly rpcMethod?: string
  readonly tool?: string
}

export type MemoryAssignment = {
  readonly agent: string
  readonly connectionId: string
  readonly defaultDecision?: Decision
  readonly cli?: readonly HostPort[]
  readonly rules?: readonly MemoryRule[]
}

export type MemorySeed = {
  readonly connections?: readonly Connection[]
  /** Connection の id から、Credential の値 */
  readonly credentials?: Readonly<Record<string, Credential>>
  readonly assignments?: readonly MemoryAssignment[]
  /** 承認の口。無ければ、承認の要る要求はどの Route でも断る */
  readonly approvals?: ApprovalPort
  /** 通る宛先の判断。既定は全部通す */
  readonly egress?: (agent: string, to: HostPort) => 'allow' | 'deny'
}

export type SeenRecord = {
  readonly entry: RequestEntry
  result?: RequestResult
  /** `sending` が書いた、承認した答え */
  sending?: { readonly by: string; readonly at: Date }
}

export type MemoryPorts = GatewayPorts & {
  /** 開いた順の記録。`close` が来るまで result は無い */
  readonly seen: SeenRecord[]
  /** 書き換えると、次の要求から効く */
  readonly state: {
    readonly connections: Map<string, Connection>
    readonly credentials: Map<string, Credential>
    readonly assignments: MemoryAssignment[]
    egress: NonNullable<MemorySeed['egress']>
    failRecords: boolean
  }
}

const fieldsOf = (to: HostPort, connection: Connection) => {
  const attach = connection.destinations.find(
    (d) => d.host === to.host && d.port === to.port,
  )?.attach
  if (!attach) return []
  return attach.kind === 'basic'
    ? [attach.field]
    : [...attach.format.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)
}

/** `judge` は本物の `decide` を呼ぶので、Rule の当たり方は本物と同じ */
export const memoryPorts = (seed: MemorySeed = {}): MemoryPorts => {
  const state: MemoryPorts['state'] = {
    connections: new Map((seed.connections ?? []).map((c) => [c.id, c])),
    credentials: new Map(Object.entries(seed.credentials ?? {})),
    assignments: [...(seed.assignments ?? [])],
    egress: seed.egress ?? (() => 'allow'),
    failRecords: false,
  }
  const seen: SeenRecord[] = []
  const approvals = seed.approvals
  const assignmentOf = (agent: string, connectionId: string) =>
    state.assignments.find((a) => a.agent === agent && a.connectionId === connectionId)
  return {
    seen,
    state,
    ...(approvals && { approvals }),
    connections: {
      get: (id) => Effect.sync(() => state.connections.get(id)),
      credential: (id, to) =>
        Effect.gen(function* () {
          const connection = state.connections.get(id)
          if (!connection) return yield* new ConnectionUnavailable({ reason: 'missing' })
          if (connection.state !== 'usable')
            return yield* new ConnectionUnavailable({ reason: connection.state })
          const stored = state.credentials.get(id)
          const fields = fieldsOf(to, connection)
          if (!stored || fields.length === 0) return null
          return Object.fromEntries(fields.flatMap((f) => (f in stored ? [[f, stored[f]!]] : [])))
        }),
    },
    assignments: {
      cliRoute: (agent, to) =>
        Effect.sync(
          () =>
            state.assignments.find(
              (a) =>
                a.agent === agent && a.cli?.some((c) => c.host === to.host && c.port === to.port),
            )?.connectionId,
        ),
      judge: (agent, connectionId, shape) =>
        Effect.sync((): Judgment => {
          const a = assignmentOf(agent, connectionId)
          if (!a) return { kind: 'unassigned' }
          const rules = (a.rules ?? []).map((r, i): RuleRow => ({
            id: i + 1,
            agent,
            connectionId,
            host: r.host ?? null,
            method: r.method,
            path: r.path,
            rpcMethod: r.rpcMethod ?? null,
            tool: r.tool ?? null,
            decision: r.decision,
            source: 'cli',
            createdAt: new Date(0),
          }))
          return {
            kind: 'decided',
            ...decide({ defaultDecision: a.defaultDecision ?? 'allow', rules }, shape),
          }
        }),
      egress: (agent, to) => Effect.sync(() => state.egress(agent, to)),
    },
    records: {
      open: (entry) =>
        Effect.suspend(() => {
          if (state.failRecords) return Effect.fail(new PortFailure({ cause: 'injected' }))
          seen.push({ entry })
          return Effect.succeed(seen.length - 1)
        }),
      close: (id, result) =>
        Effect.suspend(() => {
          if (state.failRecords) return Effect.fail(new PortFailure({ cause: 'injected' }))
          seen[id]!.result = result
          return Effect.void
        }),
      sending: (id, approved) =>
        Effect.suspend(() => {
          if (state.failRecords) return Effect.fail(new PortFailure({ cause: 'injected' }))
          seen[id]!.sending = approved
          return Effect.void
        }),
    },
  }
}
