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

/** id は並びの順（1 から）。host の既定は null、ほかの列は `RuleRow` と同じ */
export type MemoryRule = Pick<RuleRow, 'decision' | 'method' | 'path'> & {
  readonly host?: string | null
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

type SeenRecord = {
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
            rpcMethod: null,
            tool: null,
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
