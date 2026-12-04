import { createHash } from 'node:crypto'
import { Readable, Transform } from 'node:stream'

import type { Connection } from '@kurumi/connections/model'
import type { Judgment } from '@kurumi/settings/judge'
import { Effect } from 'effect'

import {
  type ApprovalResult,
  type GatewayPorts,
  type JudgedRequest,
  type Outcome,
  type PendingApproval,
  type Refusal,
  type RefusalKind,
  type RequestEntry,
  type RequestResult,
  type Route,
  type Submission,
  ownerOf,
  refusalOfState,
  shapeOf,
} from './request.ts'
import { AddressDenied, InvalidTarget, type Send, attach } from './send.ts'

const refusal = (kind: RefusalKind, message: string): Refusal => ({ kind, message })

const internal = refusal('internal', 'Kurumi の内部の失敗で、要求を送らなかった。')

const refusedOutcome = (r: Refusal): Outcome => ({ kind: 'refused', refusal: r })

const isRefusal = (x: JudgedRequest | Refusal): x is Refusal => 'kind' in x

const reconnectFix = (connection: Connection) =>
  connection.oauth
    ? `利用者が \`kurumi connection reconnect ${connection.name}\` で同意し直す。`
    : `利用者が \`kurumi connection replace ${connection.name}\` で値を入れ直す。`

const approvalRequired = (
  connection: Connection,
  route: Route,
  interactive: boolean,
  mcp: JudgedRequest['mcp'],
) => {
  const fix =
    route === 'mcp' && mcp?.tool !== undefined
      ? `\`kurumi rule add ${connection.name} --decision allow --rpc tools/call --tool ${mcp.tool}\``
      : `\`kurumi rule add ${connection.name} --decision allow --method <メソッド> --path <パス>\``
  return refusal(
    'approval-required',
    !interactive
      ? '会話の無い Turn（予定の回・整理）では承認を尋ねられないので、承認が要るこの要求は送れない。'
      : route === 'cli'
        ? `この要求は承認が要るが、CLI の Route では承認を尋ねられない。利用者が ${fix} で許可する。`
        : `この要求は承認が要るが、利用者に尋ねられなかった。利用者が ${fix} で許可する。`,
  )
}

const afterApproval = (
  connection: Connection,
  result: Exclude<ApprovalResult, { answer: 'approved' }>,
) =>
  result.answer === 'denied'
    ? refusal('approval-denied', `利用者がこの要求を断った（Connection ${connection.name}）。`)
    : refusal(
        'approval-unanswered',
        `利用者の答えが無かった（${result.why === 'timeout' ? '15 分の時間切れ' : 'Turn が終わった'}）。要求は送っていない。`,
      )

const sha256 = (body: JudgedRequest['body']) =>
  body instanceof Uint8Array ? createHash('sha256').update(body).digest('hex') : null

const attachmentOf = (connection: Connection, to: JudgedRequest['destination']) =>
  JSON.stringify(
    connection.destinations.find((d) => d.host === to.host && d.port === to.port)?.attach ?? null,
  )

const sameRequest = (a: JudgedRequest, b: JudgedRequest) =>
  a.destination.host === b.destination.host &&
  a.destination.port === b.destination.port &&
  a.method === b.method &&
  a.path === b.path &&
  a.query === b.query

const ruleLabel = (judgment: Extract<Judgment, { kind: 'decided' }>) =>
  judgment.rule === undefined
    ? 'default'
    : `${judgment.rule.id}: ${judgment.rule.decision} ${judgment.rule.method} ${judgment.rule.path}`

const queryNames = (query: string) => [...new Set(new URLSearchParams(query).keys())]

/** 流しながら大きさと SHA-256 を数える。送り先の Readable には元の本文がそのまま流れる */
const counting = (body: JudgedRequest['body']) => {
  const hash = createHash('sha256')
  let bytes = 0
  if (body === null || body instanceof Uint8Array) {
    if (body) {
      hash.update(body)
      bytes = body.length
    }
    return { body, summary: () => ({ bodyBytes: bytes, bodySha256: hash.copy().digest('hex') }) }
  }
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  body.once('error', (e) => tap.destroy(e))
  return {
    body: body.pipe(tap) as Readable,
    summary: () => ({ bodyBytes: bytes, bodySha256: hash.copy().digest('hex') }),
  }
}

type Decided = Extract<Judgment, { kind: 'decided' }>

type Refused = {
  readonly connection?: Connection
  readonly judged?: JudgedRequest
  readonly judgment?: Judgment
  readonly refusal: Refusal
}

type Cleared = {
  readonly connection: Connection
  readonly judged: JudgedRequest
  readonly judgment: Decided
  readonly refusal?: undefined
}

export type Stage = Refused | Cleared

/**
 * 段 1〜4。記録を書かず、送らない。尋ねるだけの判断が、送るときと食い違わないよう 1 つにする。
 * 段ごとに、断るならその理由で止まる。
 */
export const preview =
  (deps: { readonly ports: GatewayPorts }) =>
  (submission: Submission): Effect.Effect<Stage> => {
    const { ports } = deps
    const { turn, route, connectionId } = submission
    return Effect.gen(function* () {
      const connection = yield* ports.connections.get(connectionId)
      if (connection === undefined)
        return { refusal: refusal('connection-missing', 'この Connection は無い。') }
      if (connection.state !== 'usable')
        return {
          connection,
          refusal: refusal(
            refusalOfState(connection.state),
            connection.state === 'stopped'
              ? `Connection ${connection.name} は利用者が止めている。`
              : `Connection ${connection.name} は再接続が要る。${reconnectFix(connection)}`,
          ),
        }
      const judged = submission.parse(connection)
      if (isRefusal(judged)) return { connection, refusal: judged }
      const { destination } = judged
      const routed =
        (route === 'cli'
          ? connection.routes.cli?.destinations
          : route === 'connector'
            ? Object.values(connection.routes.connector?.targets ?? {})
            : connection.routes.mcp && [connection.routes.mcp.url]) ?? []
      if (!routed.some((d) => d.host === destination.host && d.port === destination.port))
        return {
          connection,
          judged,
          refusal: refusal(
            'destination',
            `Connection ${connection.name} は ${destination.host}:${destination.port} をこの Route で確かめていない。`,
          ),
        }
      const judgment = yield* ports.assignments.judge(turn.agent, connectionId, shapeOf(judged))
      if (judgment.kind === 'unassigned')
        return {
          connection,
          judged,
          judgment,
          refusal: refusal(
            'unassigned',
            `この Agent に Connection ${connection.name} は割り当てられていない。利用者が \`kurumi assignment add ${connection.name} --agent ${turn.agent}${route === 'cli' ? ' --cli' : ''}\` で割り当てる。`,
          ),
        }
      if (judgment.decision === 'deny')
        return {
          connection,
          judged,
          judgment,
          refusal: refusal('denied', `この要求は拒否されている（Connection ${connection.name}）。`),
        }
      return { connection, judged, judgment }
    }).pipe(Effect.catch(() => Effect.succeed({ refusal: internal })))
  }

/**
 * 3 つの Route が通る 1 本の道。失敗しない（断るのも結果の 1 つ）。
 * 口が失敗したら、閉じる側に倒して送らない。
 */
export const handle =
  (deps: { readonly ports: GatewayPorts; readonly send: Send }) =>
  (submission: Submission): Effect.Effect<Outcome> => {
    const { ports, send } = deps
    const { turn, route, connectionId } = submission

    const entryOf = ({ connection, judged, judgment }: Stage): RequestEntry => ({
      ...ownerOf(turn),
      agent: turn.agent,
      route,
      connectionId,
      connectionName: connection?.name ?? null,
      host: (judged?.destination ?? submission.at)?.host ?? null,
      port: (judged?.destination ?? submission.at)?.port ?? null,
      method: judged?.method ?? null,
      path: judged?.path ?? null,
      queryNames: judged ? queryNames(judged.query) : null,
      rpcMethod: judged?.mcp?.method ?? null,
      tool: judged?.mcp?.tool ?? null,
      toolChanged: judged?.mcp?.tool === undefined ? null : (judged.mcp.changed ?? false),
      decision: judgment?.kind === 'decided' ? judgment.decision : null,
      rule: judgment?.kind === 'decided' ? ruleLabel(judgment) : null,
      ...(submission.labels && { labels: submission.labels }),
    })

    let answered: Pick<RequestResult, 'approval' | 'answeredBy' | 'answeredAt'> = {}
    const close = (id: number, result: RequestResult) =>
      ports.records.close(id, { ...answered, ...result }).pipe(Effect.ignore)

    const check = preview({ ports })(submission)

    return Effect.gen(function* () {
      const stage = yield* check
      const id = yield* ports.records
        .open(entryOf(stage))
        .pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (id === undefined) return refusedOutcome(internal)
      const settle = (r: Refusal) =>
        close(id, { outcome: 'refused', refusal: r.kind }).pipe(Effect.as(refusedOutcome(r)))
      if (stage.refusal) return yield* settle(stage.refusal)
      const { connection, judged, judgment } = stage
      let current = connection
      const { destination } = judged
      const before = attachmentOf(connection, destination)
      if (judgment.decision === 'ask') {
        const approvals = ports.approvals
        if (route === 'cli' || !turn.interactive || approvals === undefined)
          return yield* settle(approvalRequired(connection, route, turn.interactive, judged.mcp))
        const pending: Omit<PendingApproval, 'expiresAt'> = {
          id: crypto.randomUUID(),
          turn,
          route,
          connection: { id: connection.id, name: connection.name, service: connection.service },
          request: judged,
          bodySha256: sha256(judged.body),
          ...(submission.labels && { labels: submission.labels }),
        }
        const result = yield* approvals
          .request(pending, submission.waiting ?? Effect.void, submission.ended)
          .pipe(
            Effect.onInterrupt(() =>
              close(id, {
                outcome: 'refused',
                refusal: 'approval-unanswered',
                approval: 'unanswered',
              }),
            ),
            Effect.catch(() => Effect.succeed(undefined)),
          )
        if (result === undefined)
          return yield* settle(approvalRequired(connection, route, true, judged.mcp))
        if (result.answer !== 'approved') {
          answered =
            result.answer === 'denied'
              ? { approval: 'denied', answeredBy: result.by, answeredAt: result.at }
              : { approval: 'unanswered' }
          return yield* settle(afterApproval(connection, result))
        }
        answered = { approval: 'approved', answeredBy: result.by, answeredAt: result.at }
        // 待つ間に、止めた・外した・拒否にした変更が効く。承認が上書きするのは `ask` だけ
        const again = yield* check
        if (again.refusal) return yield* settle(again.refusal)
        if (
          !sameRequest(again.judged, judged) ||
          attachmentOf(again.connection, destination) !== before
        )
          return yield* settle(
            refusal(
              'destination',
              `承認を待つ間に Connection ${connection.name} の宛先か付け方が変わったので、要求は送っていない。`,
            ),
          )
        current = again.connection
        const recorded = yield* ports.records.sending(id, { by: result.by, at: result.at }).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        )
        if (!recorded) return yield* settle(internal)
      }

      // 試しは、予定の回で許される判断までは確かめ、書き込みは送らない
      if (turn.trial && judged.method !== 'GET' && judged.method !== 'HEAD')
        return yield* settle(
          refusal(
            'trial-write',
            '登録の前の試しは、GET と HEAD しか送らない。この要求は予定の回で許される判断だが、送っていない。',
          ),
        )

      if (judgment.decision === 'allow' && judged.mcp?.changed && judged.mcp.tool !== undefined)
        yield* (
          ports.notices?.toolChanged({
            agent: turn.agent,
            connection: { id: connection.id, name: connection.name },
            tool: judged.mcp.tool,
            pinned: Object.hasOwn(connection.routes.mcp?.tools ?? {}, judged.mcp.tool)
              ? connection.routes.mcp?.tools[judged.mcp.tool]
              : undefined,
          }) ?? Effect.void
        ).pipe(Effect.ignore)

      const attachment =
        current.destinations.find((d) => d.host === destination.host && d.port === destination.port)
          ?.attach ?? null
      const attached = yield* ports.connections.credential(connectionId, destination).pipe(
        Effect.flatMap((credential) =>
          Effect.try({
            try: () => attach(judged.headers, attachment, credential),
            catch: () => internal,
          }),
        ),
        Effect.map((headers) => ({ headers })),
        Effect.catch((e) =>
          Effect.succeed({
            refusal:
              'kind' in e
                ? e
                : e._tag === 'ConnectionUnavailable'
                  ? refusal(
                      e.reason === 'missing' ? 'connection-missing' : refusalOfState(e.reason),
                      `Connection ${connection.name} の Credential を使えない（${e.reason}）。${e.reason === 'reconnect' ? reconnectFix(connection) : ''}`,
                    )
                  : internal,
          }),
        ),
      )
      if ('refusal' in attached) return yield* settle(attached.refusal)
      const { headers } = attached

      const counted = counting(judged.body)
      const sending = Effect.tryPromise({
        try: (signal) =>
          send(
            {
              destination,
              method: judged.method,
              path: judged.path,
              query: judged.query,
              headers,
              body: counted.body,
            },
            signal,
          ),
        catch: (e) => e,
      }).pipe(
        Effect.onInterrupt(() => close(id, { outcome: 'unknown', ...counted.summary() })),
        (e) =>
          submission.sendTimeoutMs === undefined ? e : Effect.timeout(e, submission.sendTimeoutMs),
      )
      return yield* sending.pipe(
        Effect.matchEffect({
          onSuccess: (response) =>
            close(id, { outcome: 'sent', status: response.status, ...counted.summary() }).pipe(
              Effect.as<Outcome>({ kind: 'sent', response }),
            ),
          onFailure: (e) =>
            e instanceof InvalidTarget
              ? settle(refusal('malformed', 'request-target は / で始まる path だけを受け付ける。'))
              : e instanceof AddressDenied
                ? settle(
                    refusal(
                      'address',
                      `${destination.host} の宛先は、内部の番地を指すので断った。`,
                    ),
                  )
                : close(id, { outcome: 'unknown', ...counted.summary() }).pipe(
                    Effect.as<Outcome>({ kind: 'unknown' }),
                  ),
        }),
      )
    })
  }
