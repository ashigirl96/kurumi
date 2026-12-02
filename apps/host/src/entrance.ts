import type { IncomingMessage, ServerResponse } from 'node:http'

import type { Connectors } from '@kurumi/agent-runtime/connectors'
import type { Connection } from '@kurumi/connections/model'
import type { EntranceContext, EntranceHandler, Seen } from '@kurumi/credential-gateway/request'
import { Effect } from 'effect'
import { z } from 'zod'

const maxBody = 16 * 1024 * 1024

export type EntranceDeps = {
  readonly connectors: Connectors
  /** その Agent の Assignment にある Connection だけ。ほかに同名があってもなくても、同じ答えになる */
  readonly assigned: (agent: string, name: string) => Promise<Connection | undefined>
}

const CallBody = z.strictObject({
  connection: z.string().max(128),
  action: z.string().max(200),
  input: z.unknown().optional(),
  files: z.array(z.unknown()).max(0).optional(),
})

type Answer = { readonly status: number; readonly body: unknown }
const answer = (status: number, body: unknown): Answer => ({ status, body })

const failure = (kind: string, message: string, requests?: Seen) => ({
  ok: false as const,
  error: { kind, message },
  ...(requests && { requests }),
})

const line = (body: unknown) => `${JSON.stringify(body)}\n`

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

const parseBody = (raw: Buffer) => {
  try {
    return CallBody.safeParse(JSON.parse(raw.toString('utf8')))
  } catch {
    return undefined
  }
}

/**
 * `POST http://kurumi.invalid/v1/call`。Agent が Action を名前と入力で呼ぶ。
 * `list`・`describe`・`ask` は #115。
 */
export const makeEntrance = (deps: EntranceDeps): EntranceHandler => {
  /** undefined は、答えるクライアントがもういないこと */
  const handle = async (
    ctx: EntranceContext,
    req: IncomingMessage,
    res: ServerResponse,
    onWaiting: () => void,
  ): Promise<Answer | undefined> => {
    const url = new URL(req.url ?? '/', 'http://kurumi.invalid')
    if (req.method !== 'POST' || url.pathname !== '/v1/call')
      return answer(404, failure('bad-request', 'この入口にある操作は POST /v1/call だけ。'))
    const raw = await readBody(req)
    if (raw === undefined) return answer(413, failure('bad-request', '本文は 16 MiB まで。'))
    const parsed = parseBody(raw)
    if (!parsed?.success)
      return answer(
        400,
        failure(
          'bad-request',
          '本文は { connection, action, input } の JSON でなければならない（files は #115）。',
        ),
      )
    const { connection: name, action, input } = parsed.data
    const connection = await deps.assigned(ctx.turn.agent, name)
    if (!connection)
      return answer(
        200,
        failure(
          'unassigned',
          `この Agent に Connection ${name} は割り当てられていない。利用者が \`kurumi assignment add <instance> ${name} --agent ${ctx.turn.agent}\` で割り当てる。`,
        ),
      )
    const route = connection.routes.connector
    if (!route)
      return answer(
        200,
        failure(
          'no-connector',
          `Connection ${name} に Connector の Route が無い。利用者が \`kurumi connection route add ${name} --connector <名前>\` で足す。`,
        ),
      )
    const opened = await Effect.runPromise(
      ctx
        .openCall({ connectionId: connection.id, connector: route.connector, action, onWaiting })
        .pipe(Effect.result),
    )
    if (opened._tag === 'Failure')
      return answer(200, failure(opened.failure.kind, opened.failure.message))
    const call = opened.success
    // 切れたクライアントの呼び出しは、待つ人がいないので送らない
    const disconnected = new AbortController()
    res.once('close', () => disconnected.abort())
    const signal = AbortSignal.any([ctx.signal, disconnected.signal])
    signal.addEventListener('abort', () => void Effect.runPromise(call.close), { once: true })
    try {
      const outcome = await deps.connectors.call(
        { turnId: ctx.turn.turnId, connectionId: connection.id, connector: route.connector },
        ctx.scope,
        { id: call.id, action, input },
        (request) => Effect.runPromise(call.submit(request), { signal }),
      )
      const seen = await Effect.runPromise(call.seen)
      if (signal.aborted) return undefined
      if (outcome.kind === 'sandbox-failed')
        return answer(
          200,
          failure('sandbox-failed', `Connector Sandbox を捨てた（${outcome.reason}）。`, seen),
        )
      if (!outcome.ok) return answer(200, reasonOf(seen, outcome.error))
      return answer(200, { ok: true, value: outcome.value, files: [], requests: seen })
    } finally {
      await Effect.runPromise(call.close)
    }
  }
  // 応答は 1 行 1 JSON。承認を利用者に出したときだけ、結果の前に待っている行を出す
  const headers = { 'content-type': 'application/x-ndjson' }
  return async (ctx, req, res) => {
    const waiting = () => {
      if (res.headersSent || res.destroyed) return
      res.writeHead(200, headers).write(line({ state: 'waiting', reason: 'approval-required' }))
    }
    const out = await handle(ctx, req, res, waiting)
    if (out === undefined) res.destroy()
    else if (res.headersSent) res.end(line(out.body))
    else res.writeHead(out.status, headers).end(line(out.body))
  }
}
