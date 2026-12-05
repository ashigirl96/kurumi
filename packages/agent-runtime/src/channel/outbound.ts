import { join } from 'node:path'

import { Cause, Data, Duration, Effect, Exit, Option, Queue, Schedule } from 'effect'

import { logFailureOnChange } from '../failure-log.ts'
import { type Rewrite, type ScheduleCard, cardsOfOutbound, rewritesOf } from '../schedule/card.ts'
import type { TurnId } from '../schema.ts'
import {
  AgentRuntimeDb,
  type DbError,
  type PartReceipt,
  claimNextOutbound,
  markDelivered,
  markUndeliverable,
  postsOf,
  recordPart,
  releaseOutbound,
} from '../store.ts'
import { outboxRoot, removeStaged } from './outbound-files.ts'

export const footnoteSeparator = '\n---\n'

type OutboundBase = {
  readonly id: number
  readonly channel: string
  readonly room: string
  /** スレッドの会話なら根の発言の ts。送信メッセージはそのスレッドへ出す */
  readonly threadRoot?: string | undefined
  /** 根がまだ無いスレッドの会話。1 つ目の部分を本流へ出し、続きの部分と添付ファイルはその部分のスレッドへ出す */
  readonly startsThread?: boolean
  readonly agent: string
  readonly sessionId: string
  readonly turnId: TurnId | null
  readonly body: string
  /** 付けて送るファイル。`path` は Host の絶対パスで、届くか諦めるまで残る */
  readonly attachments: readonly {
    readonly name: string
    readonly type: string
    readonly path: string
  }[]
}

export type OutboundToDeliver =
  /** カードは最後の部分に添える */
  | (OutboundBase & { readonly kind: 'final'; readonly cards: readonly ScheduleCard[] })
  /** カードだけの投稿 */
  | (OutboundBase & { readonly kind: 'schedule'; readonly cards: readonly ScheduleCard[] })
  | (OutboundBase & { readonly kind: 'progress' | 'notice' })
  /** 成功しても ts は返さない */
  | (OutboundBase & { readonly kind: 'schedule-refresh'; readonly rewrites: readonly Rewrite[] })

/** 送り直しても届かないので、行を failed で終えて送り直さない */
export class Undeliverable extends Data.TaggedError('Undeliverable')<{
  readonly reason: string
}> {}

/** 前の試みまでに届いた部分。送り直しは、ここから続きを出す */
type DeliveryProgress = {
  /** 届いた投稿の ts。部分の順に並ぶ */
  readonly posts: readonly string[]
  /** 届いた添付ファイルの数 */
  readonly files: number
}

/** 部分を 1 つ送るたびに `record` を呼ぶ。記録が終わるまでは、その部分は届いたことにならない */
export type Deliver = (
  message: OutboundToDeliver,
  progress: DeliveryProgress,
  record: (receipt: PartReceipt) => Effect.Effect<void, DbError>,
) => Effect.Effect<void, unknown>

const undeliverableOf = (exit: Exit.Exit<unknown, unknown>) => {
  const error = Exit.isFailure(exit)
    ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
    : undefined
  return error instanceof Undeliverable ? error : undefined
}

type Claimed = NonNullable<Effect.Success<ReturnType<typeof claimNextOutbound>>>

/** カードと書き直しは、送るときの DB の状態で作る */
const toDeliver = (
  next: Omit<Claimed, 'attachments'> & Pick<OutboundToDeliver, 'attachments'>,
  now: number,
) =>
  Effect.gen(function* () {
    const { kind, scheduleId, ...base } = next
    if (kind === 'final' || kind === 'schedule')
      return {
        ...base,
        kind,
        cards: yield* cardsOfOutbound(next.id, now),
      } satisfies OutboundToDeliver
    if (kind === 'schedule-refresh')
      return {
        ...base,
        kind,
        rewrites: scheduleId === null ? [] : yield* rewritesOf(scheduleId, now),
      } satisfies OutboundToDeliver
    return { ...base, kind } satisfies OutboundToDeliver
  })

export const makeOutbox = (
  deliverOf: (agent: string, channel: string) => Deliver | undefined,
  retryDelay: Duration.Input,
  deliverTimeout: Duration.Input = '60 seconds',
  agentDirOf: (agent: string) => string | undefined = () => undefined,
  clock: () => number = Date.now,
) =>
  Effect.gen(function* () {
    const wake = yield* Queue.sliding<void>(1)
    yield* Queue.offer(wake, undefined)
    // 失敗し続ける会話がほかの会話の配達を止めないよう、失敗したセッションをしばらくよける。
    const backoffUntil = new Map<string, number>()

    const deliverOne = Effect.gen(function* () {
      const db = yield* AgentRuntimeDb
      const now = Date.now()
      for (const [sessionId, until] of backoffUntil)
        if (until <= now) backoffUntil.delete(sessionId)
      const next = yield* claimNextOutbound([...backoffUntil.keys()])
      if (!next) {
        yield* backoffUntil.size === 0
          ? Queue.take(wake)
          : Effect.raceFirst(Queue.take(wake), Effect.sleep(retryDelay))
        return
      }
      const deliver = deliverOf(next.agent, next.channel)
      const exit = yield* (
        deliver
          ? Effect.gen(function* () {
              const dir = agentDirOf(next.agent)
              if (next.attachments !== null && dir === undefined)
                return yield* Effect.fail(new Error(`no agent named ${next.agent}`))
              const attachments = (next.attachments ?? []).map((file) => ({
                name: file.name,
                type: file.type,
                path: join(outboxRoot(dir!), file.staged),
              }))
              return yield* deliver(
                yield* toDeliver({ ...next, attachments }, clock()),
                { posts: yield* postsOf(next.id), files: next.deliveredFiles },
                (receipt) =>
                  recordPart(next, receipt).pipe(Effect.provideService(AgentRuntimeDb, db)),
              )
            })
          : Effect.fail(new Error(`unknown channel: ${next.channel}`))
      ).pipe(Effect.timeout(deliverTimeout), Effect.exit)
      // 配達し直しも取りこぼしもしないよう、記録だけをやり直す。
      const gaveUp = undeliverableOf(exit)
      const record = Exit.isSuccess(exit)
        ? markDelivered(next.id)
        : gaveUp
          ? markUndeliverable(next.id)
          : releaseOutbound(next.id)
      yield* record.pipe(
        Effect.catch((error) =>
          Effect.logWarning(`outbound ${next.id} not recorded`, error).pipe(
            Effect.andThen(record.pipe(Effect.retry(Schedule.spaced(retryDelay)))),
          ),
        ),
      )
      // 届くか諦めるかした行が、送るファイルの置き場の最後の持ち主なので、ここで消す。
      const dir = agentDirOf(next.agent)
      if (
        (Exit.isSuccess(exit) || gaveUp !== undefined) &&
        next.attachments !== null &&
        dir !== undefined
      )
        yield* Effect.promise(() => removeStaged(dir, next.attachments!))
      if (Exit.isFailure(exit) && gaveUp !== undefined)
        yield* Effect.logWarning(`outbound ${next.id} is undeliverable`, exit.cause)
      else if (Exit.isFailure(exit)) {
        backoffUntil.set(next.sessionId, Date.now() + Duration.toMillis(retryDelay))
        yield* Effect.logWarning(`outbound ${next.id} was not delivered`, exit.cause)
      }
    })

    const run = deliverOne.pipe(
      Effect.tapCause(() => Effect.sleep(retryDelay)),
      logFailureOnChange('outbound loop failed'),
      Effect.forever,
    )

    return { notify: Queue.offer(wake, undefined).pipe(Effect.asVoid), run }
  })
