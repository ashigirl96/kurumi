import type { IncomingMessage, ServerResponse } from 'node:http'

import { WireFile } from '@kurumi/agent-runtime/connector-wire'
import type { CallOutcome, Connectors } from '@kurumi/agent-runtime/connectors'
import { toolNameRule } from '@kurumi/connections/mcp'
import { type Connection, type ConnectorRef, mcpRef } from '@kurumi/connections/model'
import { parseConnector } from '@kurumi/credential-gateway/connector-call'
import { askSession, parseMcp } from '@kurumi/credential-gateway/mcp-route'
import { normalizeTarget } from '@kurumi/credential-gateway/normalize'
import type { Stage } from '@kurumi/credential-gateway/pipeline'
import {
  type EntranceContext,
  type EntranceHandler,
  type Refusal,
  type Route,
  type Seen,
  type Submission,
  ownerKey,
} from '@kurumi/credential-gateway/request'
import { Effect } from 'effect'
import { z } from 'zod'

const maxBody = 16 * 1024 * 1024

export type EntranceDeps = {
  readonly connectors: Connectors
  /** その Agent の Assignment にある Connection だけ。ほかに同名があってもなくても、同じ答えになる */
  /** 外から足した Connector の木が pin と合わなければ投げる */
  readonly verifyPin: (ref: ConnectorRef) => void
  readonly assigned: (agent: string, name: string) => Promise<Connection | undefined>
  /** その Agent の Assignment の Connection（名前順） */
  readonly assignedAll: (agent: string) => Promise<readonly Connection[]>
  /** `handle` の段 1〜4。記録を書かず、送らない */
  readonly preview: (submission: Submission) => Effect.Effect<Stage>
  /** 承認を待つ間、状態の行を繰り返す間隔。既定は 30 秒 */
  readonly heartbeatMs?: number
}

type WireFileList = NonNullable<z.infer<typeof CallBody>['files']>

const maxFilesBytes = 8 * 1024 * 1024

const CallBody = z.strictObject({
  connection: z.string().max(128),
  action: z.string().max(200),
  input: z.unknown().optional(),
  files: z.array(WireFile).max(32).optional(),
})
const DescribeBody = z.strictObject({
  connection: z.string().max(128),
  action: z.string().max(200).optional(),
})
const AskBody = z.strictObject({
  connection: z.string().max(128),
  action: z.string().max(200).optional(),
  /** MCP の Connection の道具の名前 */
  tool: z.string().max(128).optional(),
  method: z.string().max(16).optional(),
  host: z.string().max(253).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  path: z.string().max(4096).optional(),
})

type Answer = { readonly status: number; readonly body: unknown }
const answer = (status: number, body: unknown): Answer => ({ status, body })

const line = (body: unknown) => `${JSON.stringify(body)}\n`

const failure = (kind: string, message: string, requests?: Seen) => ({
  ok: false as const,
  error: { kind, message },
  ...(requests && { requests }),
})

const readBody = async (req: IncomingMessage): Promise<Buffer | undefined> => {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > maxBody) return undefined
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/** Connector が出した `error` は確かめていない文なので、頭だけを添える */
const unverified = (text: string) => `（Connector の申告、確かめていない）${text.slice(0, 2000)}`

/** Agent に返す理由は、Host が見た事実から作る */
const reasonOf = (seen: Seen, connectorError: string) => {
  const refusal = seen.refused.at(-1)
  if (refusal)
    return failure(
      refusal.kind,
      `Host が要求を断った: ${refusal.message}${connectorError === '' ? '' : ` ${unverified(connectorError)}`}`,
      seen,
    )
  if (seen.unknown > 0)
    return failure(
      'unknown',
      '要求を送り始めたが、結果が分からない。Host は送り直していない。同じ操作をやり直す前に、相手の状態を確かめること。',
      seen,
    )
  return failure('action-failed', unverified(connectorError), seen)
}

const parseBody = <T extends z.ZodType>(schema: T, raw: Buffer) => {
  try {
    return schema.safeParse(raw.length === 0 ? {} : JSON.parse(raw.toString('utf8')))
  } catch {
    return undefined
  }
}

const decodedBytes = (base64: string) => Math.floor((base64.length * 3) / 4)

const unassigned = (agent: string, name: string) =>
  failure(
    'unassigned',
    `この Agent に Connection ${name} は割り当てられていない。利用者が \`kurumi assignment add ${name} --agent ${agent}\` で割り当てる。`,
  )

const noConnector = (name: string) =>
  failure(
    'no-connector',
    `Connection ${name} に Connector か MCP の Route が無い。利用者が \`kurumi connection route add ${name} --connector <名前>\` か \`--mcp <URL>\` で足す。`,
  )

/** MCP のサーバーが出した道具の一覧。サーバーの申告で、確かめていない */
const McpTools = z.object({
  tools: z.array(
    z.object({
      name: z.string().regex(toolNameRule),
      description: z.string(),
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
    }),
  ),
})

const denied = (r: Refusal) => ({
  decision: 'deny' as const,
  reason: { kind: r.kind, message: r.message },
})

/** 尋ねる要求の形を、実際に送るときと同じ入口の検査（`parseConnector`、`normalizeTarget`）に通す */
const askSubmission = (
  ctx: EntranceContext,
  connection: Connection,
  b: z.infer<typeof AskBody> & { method: string; path: string },
): Submission => {
  const method = b.method.toUpperCase()
  const targets = Object.entries(connection.routes.connector?.targets ?? {})
  const only = targets.length === 1 ? targets[0]![1] : undefined
  const host = b.host?.toLowerCase() ?? only?.host ?? connection.routes.cli?.destinations[0]?.host
  const port = b.port ?? (b.host === undefined && only ? only.port : 443)
  const base = { turn: ctx.turn, connectionId: connection.id }
  const hit = targets
    .filter(([, t]) => t.host === host && t.port === port && b.path.startsWith(t.basePath))
    .toSorted(([, a], [, c]) => c.basePath.length - a.basePath.length)[0]
  if (hit)
    return {
      ...base,
      route: 'connector',
      parse: parseConnector({
        target: hit[0],
        method,
        path: b.path.slice(hit[1].basePath.length),
        headers: {},
      }),
    }
  const viaCli = connection.routes.cli?.destinations.some((d) => d.host === host && d.port === port)
  const route: Route = viaCli ? 'cli' : 'connector'
  return {
    ...base,
    route,
    parse: () => {
      const normalized = normalizeTarget(b.path)
      if ('kind' in normalized) return normalized
      return {
        destination: { host: host ?? '', port },
        method,
        path: normalized.path,
        query: normalized.query,
        headers: new Headers(),
        body: null,
      }
    },
  }
}

/** 1 つの Connection の呼び出しは、Connector か MCP のどちらかの Connector Sandbox へ行く（Connector の Route があればそちら） */
const refOf = (connection: Connection): ConnectorRef | undefined =>
  connection.routes.connector?.connector ?? (connection.routes.mcp ? mcpRef : undefined)

const keyOf = (ctx: EntranceContext, connection: Connection) => {
  const connector = refOf(connection)
  return (
    connector && {
      owner: ownerKey(ctx.turn),
      connectionId: connection.id,
      connector,
    }
  )
}

/**
 * `POST http://kurumi.invalid/v1/<op>`。`call` は Action を名前と入力で呼び、`list`・`describe`・`ask` は
 * その Agent の Assignment の Connection だけを扱う。
 */
export const makeEntrance = (deps: EntranceDeps): EntranceHandler => {
  const list = async (ctx: EntranceContext): Promise<Answer> => {
    const connections = await deps.assignedAll(ctx.turn.agent)
    return answer(200, {
      ok: true,
      connections: connections.map((c) => ({
        name: c.name,
        service: c.service,
        state: c.state,
        routes: Object.entries(c.routes)
          .filter(([, v]) => v !== undefined)
          .map(([k]) => k),
        destinations: c.destinations.map((d) => `${d.host}:${d.port}`),
      })),
    })
  }

  /** undefined は、答えるクライアントがもういないこと */
  const invoke = async (
    ctx: EntranceContext,
    res: ServerResponse,
    connection: Connection,
    connector: ConnectorRef,
    spec: { readonly action: string; readonly input: unknown; readonly files: WireFileList },
    onWaiting: () => void,
  ): Promise<
    | { readonly done: Answer }
    | { readonly outcome: Extract<CallOutcome, { kind: 'done' }>; readonly seen: Seen }
    | undefined
  > => {
    const { action, input, files } = spec
    try {
      deps.verifyPin(connector)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      return { done: answer(200, failure('sandbox-failed', message)) }
    }
    const opened = await Effect.runPromise(
      ctx
        .openCall({ connectionId: connection.id, connector, action, onWaiting })
        .pipe(Effect.result),
    )
    if (opened._tag === 'Failure')
      return { done: answer(200, failure(opened.failure.kind, opened.failure.message)) }
    const opening = opened.success
    // 切れたクライアントの呼び出しは、待つ人がいないので送らない
    const disconnected = new AbortController()
    res.once('close', () => disconnected.abort())
    const signal = AbortSignal.any([ctx.signal, disconnected.signal])
    signal.addEventListener('abort', () => void Effect.runPromise(opening.close), { once: true })
    try {
      const outcome = await deps.connectors.call(
        { owner: ownerKey(ctx.turn), connectionId: connection.id, connector },
        ctx.scope,
        { id: opening.id, action, input, files },
        (request) => Effect.runPromise(opening.submit(request), { signal }),
      )
      const seen = await Effect.runPromise(opening.seen)
      if (signal.aborted) return undefined
      if (outcome.kind === 'sandbox-failed')
        return {
          done: answer(
            200,
            failure('sandbox-failed', `Connector Sandbox を捨てた（${outcome.reason}）。`, seen),
          ),
        }
      return { outcome, seen }
    } finally {
      await Effect.runPromise(opening.close)
    }
  }

  /** MCP のサーバーの道具の一覧。道具を発見する入口の代わりに、予約名 `tools/list` で Connector Sandbox の中のクライアントに頼む */
  const mcpTools = async (
    ctx: EntranceContext,
    res: ServerResponse,
    connection: Connection,
  ): Promise<
    { readonly done: Answer } | { readonly tools: z.infer<typeof McpTools>['tools'] } | undefined
  > => {
    const ran = await invoke(
      ctx,
      res,
      connection,
      mcpRef,
      { action: 'tools/list', input: null, files: [] },
      () => {},
    )
    if (!ran) return undefined
    if ('done' in ran) return ran
    if (!ran.outcome.ok) return { done: answer(200, reasonOf(ran.seen, ran.outcome.error)) }
    const parsed = McpTools.safeParse(ran.outcome.value)
    return parsed.success
      ? { tools: parsed.data.tools }
      : {
          done: answer(
            200,
            failure('action-failed', unverified('道具の一覧が、知らない形で返った。'), ran.seen),
          ),
        }
  }

  const describe = async (
    ctx: EntranceContext,
    res: ServerResponse,
    b: z.infer<typeof DescribeBody>,
  ): Promise<Answer | undefined> => {
    const connection = await deps.assigned(ctx.turn.agent, b.connection)
    if (!connection) return answer(200, unassigned(ctx.turn.agent, b.connection))
    const key = keyOf(ctx, connection)
    if (!key) return answer(200, noConnector(b.connection))
    if (key.connector.origin === 'mcp') {
      const found = await mcpTools(ctx, res, connection)
      if (!found) return undefined
      if ('done' in found) return found.done
      if (b.action === undefined)
        return answer(200, {
          ok: true,
          connection: b.connection,
          actions: found.tools.map((t) => ({ action: t.name, description: t.description })),
        })
      const tool = found.tools.find((t) => t.name === b.action)
      if (!tool)
        return answer(
          200,
          failure('unknown-action', `Connection ${b.connection} に道具 ${b.action} は無い。`),
        )
      return answer(200, {
        ok: true,
        connection: b.connection,
        action: tool.name,
        description: tool.description,
        input: tool.inputSchema ?? {},
        output: tool.outputSchema ?? null,
      })
    }
    const sandboxFailed = answer(
      200,
      failure('sandbox-failed', 'Connector Sandbox が答えなかったので、捨てた。'),
    )
    if (b.action === undefined) {
      const actions = await deps.connectors.list(key, ctx.scope)
      return actions ? answer(200, { ok: true, connection: b.connection, actions }) : sandboxFailed
    }
    const found = await deps.connectors.describe(key, ctx.scope, b.action)
    if (!found) return sandboxFailed
    // Connector は、知らない Action に input が null の答えを返す
    if (found.input === null)
      return answer(
        200,
        failure('unknown-action', `Connection ${b.connection} に Action ${b.action} は無い。`),
      )
    return answer(200, { ok: true, connection: b.connection, ...found })
  }

  const ask = async (ctx: EntranceContext, b: z.infer<typeof AskBody>) => {
    const connection = await deps.assigned(ctx.turn.agent, b.connection)
    if (!connection) return answer(200, unassigned(ctx.turn.agent, b.connection))
    if (connection.routes.mcp && b.tool !== undefined) {
      const raw = {
        method: 'POST',
        body64: Buffer.from(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: b.tool },
          }),
        ).toString('base64'),
      }
      const stage = await Effect.runPromise(
        deps.preview({
          turn: ctx.turn,
          route: 'mcp',
          connectionId: connection.id,
          parse: parseMcp(raw, askSession(connection, b.tool)),
        }),
      )
      if (stage.refusal) return answer(200, denied(stage.refusal))
      return answer(200, { decision: stage.judgment.decision })
    }
    if (b.method === undefined || b.path === undefined)
      return answer(200, {
        decision: 'requires-request-shape',
        message: connection.routes.mcp
          ? 'MCP の道具は tool に名前を渡す。ほかは、要求の形（method、path と、必要なら host、port）を渡す。'
          : 'Action の名前だけでは、許可・承認・拒否を前もって答えられない。要求の形（method、path と、必要なら host、port）を渡す。',
      })
    const stage = await Effect.runPromise(
      deps.preview(askSubmission(ctx, connection, { ...b, method: b.method, path: b.path })),
    )
    if (stage.refusal) return answer(200, denied(stage.refusal))
    return answer(200, { decision: stage.judgment.decision })
  }

  /** undefined は、答えるクライアントがもういないこと */
  const call = async (
    ctx: EntranceContext,
    res: ServerResponse,
    b: z.infer<typeof CallBody>,
    onWaiting: () => void,
  ): Promise<Answer | undefined> => {
    const { connection: name, action, input } = b
    const files = b.files ?? []
    if (new Set(files.map((f) => f.name)).size !== files.length)
      return answer(400, failure('bad-request', 'files の name が重なっている。'))
    if (files.reduce((n, f) => n + decodedBytes(f.base64), 0) > maxFilesBytes)
      return answer(413, failure('bad-request', 'files の合計は 8 MiB まで。'))
    const connection = await deps.assigned(ctx.turn.agent, name)
    if (!connection) return answer(200, unassigned(ctx.turn.agent, name))
    const connector = refOf(connection)
    if (!connector) return answer(200, noConnector(name))
    // 予約名は、道具の名前に使えない（`/` を含む）
    if (connector.origin === 'mcp' && !toolNameRule.test(action))
      return answer(
        200,
        failure('unknown-action', `道具の名前 ${action.slice(0, 64)} が正しくない。`),
      )
    const ran = await invoke(ctx, res, connection, connector, { action, input, files }, onWaiting)
    if (!ran) return undefined
    if ('done' in ran) return ran.done
    const { outcome, seen } = ran
    if (!outcome.ok) return answer(200, reasonOf(seen, outcome.error))
    return answer(200, { ok: true, value: outcome.value, files: outcome.files, requests: seen })
  }

  const handle = async (
    ctx: EntranceContext,
    req: IncomingMessage,
    res: ServerResponse,
    onWaiting: () => void,
  ): Promise<Answer | undefined> => {
    const url = new URL(req.url ?? '/', 'http://kurumi.invalid')
    const op = url.pathname.replace(/^\/v1\//, '')
    if (req.method !== 'POST' || !['call', 'list', 'describe', 'ask'].includes(op))
      return answer(
        404,
        failure('bad-request', 'この入口にある操作は POST /v1/{call,list,describe,ask} だけ。'),
      )
    const raw = await readBody(req)
    if (raw === undefined) return answer(413, failure('bad-request', '本文は 16 MiB まで。'))
    const bad = (shape: string) =>
      answer(400, failure('bad-request', `本文は ${shape} の JSON でなければならない。`))
    if (op === 'list') {
      const parsed = parseBody(z.strictObject({}), raw)
      return parsed?.success ? list(ctx) : bad('{}')
    }
    if (op === 'describe') {
      const parsed = parseBody(DescribeBody, raw)
      return parsed?.success ? describe(ctx, res, parsed.data) : bad('{ connection, action? }')
    }
    if (op === 'ask') {
      const parsed = parseBody(AskBody, raw)
      return parsed?.success
        ? ask(ctx, parsed.data)
        : bad('{ connection, method, host?, port?, path }')
    }
    const parsed = parseBody(CallBody, raw)
    return parsed?.success
      ? call(ctx, res, parsed.data, onWaiting)
      : bad('{ connection, action, input, files? }（files は { name, mediaType, base64 } の配列）')
  }

  // 応答は 1 行 1 JSON。承認を利用者に出したときだけ、結果の前に待っている行を出す
  const headers = { 'content-type': 'application/x-ndjson' }
  // 黙っている接続は、Bun の `fetch` が 6 分で切る。Docker の中継を通る長い待ちも、沈黙のまま 10 分を超えると切られた（測った）。
  // 行を繰り返して、どちらにも切らせない。
  const waitingLine = line({ state: 'waiting', reason: 'approval-required' })
  return async (ctx, req, res) => {
    let beat: ReturnType<typeof setInterval> | undefined
    const waiting = () => {
      if (beat !== undefined || res.destroyed) return
      res.writeHead(200, headers).write(waitingLine)
      beat = setInterval(() => void res.write(waitingLine), deps.heartbeatMs ?? 30_000)
    }
    try {
      const out = await handle(ctx, req, res, waiting)
      if (out === undefined) res.destroy()
      else if (res.headersSent) res.end(line(out.body))
      else res.writeHead(out.status, headers).end(line(out.body))
    } finally {
      clearInterval(beat)
    }
  }
}
