import { randomUUID } from 'node:crypto'

import { type Connection, isMethod } from '@kurumi/connections/model'
import { Effect, Exit, Fiber } from 'effect'

import { normalizeTarget } from './normalize.ts'
import type {
  Call,
  CallEnd,
  CallSpec,
  JudgedRequest,
  Outcome,
  Refusal,
  Reply,
  Seen,
  Submission,
  TurnRef,
} from './request.ts'

export const maxBody = 8 * 1024 * 1024

const refuse = (kind: Refusal['kind'], message: string): Refusal => ({ kind, message })
const malformed = (message: string) => refuse('malformed', message)

const requestKeys = new Set(['target', 'method', 'path', 'headers', 'body64', 'retry'])
const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

const base64Rule = /^[A-Za-z0-9+/]*={0,2}$/

/**
 * Connector Sandbox が出した要求を、確かめた写し（`routes.connector`）に照らして 1 つの形にする。
 * 宛先と付け方は写しから引き、知らない欄・別名・ヘッダー・method は断る。
 */
export const parseConnector =
  (raw: unknown) =>
  (connection: Connection): JudgedRequest | Refusal => {
    if (!isObject(raw) || Object.keys(raw).some((k) => !requestKeys.has(k)))
      return malformed('Connector の要求に、知らない欄がある。')
    const { target: alias, method, path, headers: rawHeaders, body64, retry } = raw
    if (typeof alias !== 'string') return malformed('Connector の要求の target が文字列でない。')
    const target = Object.hasOwn(connection.routes.connector?.targets ?? {}, alias)
      ? connection.routes.connector?.targets[alias]
      : undefined
    if (!target)
      return refuse(
        'destination',
        `Connection ${connection.name} は、宛先の別名 ${alias.slice(0, 64)} を確かめていない。`,
      )
    if (typeof method !== 'string' || !isMethod(method))
      return malformed('Connector の要求の method が標準の綴りでない。')
    if (!target.methods.includes(method))
      return refuse('destination', `宛先 ${alias} は ${method} を確かめていない。`)
    if (typeof path !== 'string' || path.startsWith('/'))
      return malformed('Connector の要求の path が、/ で始まらない相対の形でない。')
    const normalized = normalizeTarget(`${target.basePath}${path}`)
    if ('kind' in normalized) return normalized
    if (!isObject(rawHeaders)) return malformed('Connector の要求の headers が表でない。')
    if (retry !== undefined && retry !== 'never')
      return malformed('Connector の要求の retry が不正。')
    const allowed = new Set(['accept', 'content-type', ...target.headers])
    const headers = new Headers()
    for (const [name, value] of Object.entries(rawHeaders)) {
      const lower = name.toLowerCase()
      if (typeof value !== 'string' || /[\p{Cc}]/u.test(value) || /[^\x21-\x7e]/.test(name))
        return malformed('Connector の要求のヘッダーが不正。')
      if (!allowed.has(lower) || headers.has(lower))
        return malformed(`Connector の要求に、許していないヘッダー ${lower.slice(0, 64)} がある。`)
      headers.set(lower, value)
    }
    headers.set('user-agent', 'kurumi')
    let body: Uint8Array | null = null
    if (body64 !== undefined) {
      if (typeof body64 !== 'string' || !base64Rule.test(body64))
        return malformed('Connector の要求の本文が base64 でない。')
      if ((body64.length / 4) * 3 > maxBody + 3)
        return malformed('Connector の要求の本文が大きすぎる。')
      body = Buffer.from(body64, 'base64')
      if (body.length > maxBody) return malformed('Connector の要求の本文が大きすぎる。')
      if (method === 'GET' || method === 'HEAD')
        if (body.length > 0) return malformed(`${method} の要求に本文は付けられない。`)
    }
    return {
      destination: { host: target.host, port: target.port },
      method,
      path: normalized.path,
      query: normalized.query,
      headers,
      body: body && body.length > 0 ? body : null,
    }
  }

const readLimited = async (response: Response): Promise<Uint8Array | undefined> => {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBody) {
      await reader.cancel().catch(() => {})
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

const toReply = (outcome: Outcome): Effect.Effect<Reply> =>
  outcome.kind === 'refused'
    ? Effect.succeed({ kind: 'refused', refusal: outcome.refusal })
    : outcome.kind === 'unknown'
      ? Effect.succeed({ kind: 'unknown' })
      : Effect.promise(async (): Promise<Reply> => {
          try {
            const body = await readLimited(outcome.response)
            if (body === undefined) return { kind: 'unknown' }
            return {
              kind: 'response',
              status: outcome.response.status,
              headers: [...outcome.response.headers].filter(([k]) => k !== 'set-cookie'),
              body64: Buffer.from(body).toString('base64'),
            }
          } catch {
            return { kind: 'unknown' }
          }
        })

/**
 * Host が振り分けた 1 つの呼び出し。`close` の後の `submit` は `malformed` で断り、走っている送信は中断する。
 * 呼び出しの番号は Host が作るので、Connector は自分の番号以外を指せない。
 */
export const makeCall = (o: {
  readonly handle: (submission: Submission) => Effect.Effect<Outcome>
  readonly turn: TurnRef
  readonly spec: CallSpec
  /** 送信から応答を読み切るまで。承認を待つ時間は数えない */
  readonly timeoutMs?: number
  /** 閉じた理由。承認を待つ要求の表示に出す */
  readonly ended?: () => CallEnd
  /** Connector の Route の入口の代わりに使う入口（MCP） */
  readonly entry?: {
    readonly route: 'mcp'
    readonly parse: (raw: unknown) => (connection: Connection) => JudgedRequest | Refusal
    /** 検査を通った要求と、その応答。呼び出しごとの状態を覚える */
    readonly observe: (judged: JudgedRequest, reply: Reply) => void
  }
}): Call => {
  const id = randomUUID()
  const running = new Set<Fiber.Fiber<Reply>>()
  const counts = { sent: 0, refused: [] as Refusal[], unknown: 0 }
  let closed = false
  const labels = { connector: o.spec.connector.name, action: o.spec.action }

  const timeoutMs = o.timeoutMs ?? 60_000
  const onWaiting = o.spec.onWaiting
  const run = (raw: unknown): Effect.Effect<Reply> => {
    let judged: JudgedRequest | undefined
    const parse = (connection: Connection) => {
      const parsed = (o.entry?.parse ?? parseConnector)(raw)(connection)
      if (!('kind' in parsed)) judged = parsed
      return parsed
    }
    return o
      .handle({
        turn: o.turn,
        route: o.entry?.route ?? 'connector',
        connectionId: o.spec.connectionId,
        labels,
        parse,
        sendTimeoutMs: timeoutMs,
        ...(onWaiting && { waiting: Effect.sync(onWaiting) }),
        ...(o.ended && { ended: o.ended }),
      })
      .pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            if (outcome.kind === 'sent') counts.sent += 1
            else if (outcome.kind === 'refused') counts.refused.push(outcome.refusal)
            else counts.unknown += 1
          }),
        ),
        Effect.flatMap((outcome) =>
          toReply(outcome).pipe(
            Effect.timeout(timeoutMs),
            Effect.catch(() =>
              Effect.sync((): Reply => ((counts.unknown += 1), { kind: 'unknown' })),
            ),
            Effect.tap((reply) => Effect.sync(() => judged && o.entry?.observe(judged, reply))),
          ),
        ),
      )
  }

  return {
    id,
    submit: (raw) =>
      Effect.gen(function* () {
        if (closed)
          return {
            kind: 'refused',
            refusal: malformed('この呼び出しは終わっているので、Credential の付与は頼めない。'),
          } satisfies Reply
        const fiber = yield* Effect.forkDetach(run(raw))
        running.add(fiber)
        const exit = yield* Fiber.await(fiber)
        running.delete(fiber)
        return Exit.isSuccess(exit) ? exit.value : ({ kind: 'unknown' } satisfies Reply)
      }),
    seen: Effect.sync((): Seen => ({ ...counts, refused: [...counts.refused] })),
    close: Effect.suspend(() => {
      closed = true
      return Effect.forEach([...running], (f) => Fiber.interrupt(f), { discard: true })
    }),
  }
}
