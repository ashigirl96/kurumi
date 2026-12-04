import { type Duration, Effect } from 'effect'

import { postTarget, placeOf } from './conversation-place.ts'
import { type ConversationRow, type InboundRow } from './store.ts'

export type IndicatorTarget = {
  readonly channel: string
  readonly agent: string
  readonly room: string
  /** 表示を付ける発言の id。 */
  readonly anchor: string
}

export type WorkingIndicator = {
  readonly show: (target: IndicatorTarget) => Effect.Effect<void, unknown>
  readonly clear: (target: IndicatorTarget) => Effect.Effect<void, unknown>
}

export type IndicatorStop = IndicatorTarget & {
  readonly fromUser: boolean
}

export type StopOutcome = 'requested' | 'not-allowed' | 'no-turn'

const apiTimeout = '10 seconds'

const bestEffort = (what: string, effect: Effect.Effect<void, unknown>) =>
  effect.pipe(
    Effect.timeout(apiTimeout),
    Effect.catch((error) => Effect.logWarning(`working indicator ${what} failed`, error)),
  )

export const indicatorAnchorOf = (
  conversation: Pick<ConversationRow, 'threadRoot'>,
  inbound: readonly (Pick<InboundRow, 'platformMessageId' | 'wakes'> &
    Partial<Pick<InboundRow, 'occurrenceId'>>)[],
): string | undefined =>
  inbound.length === 0
    ? undefined
    : conversation.threadRoot !== ''
      ? postTarget(placeOf(conversation.threadRoot))
      : // 予定の回には、本流に付ける発言が無い。
        (
          inbound.findLast((row) => row.wakes && !row.occurrenceId) ??
          inbound.findLast((row) => !row.occurrenceId)
        )?.platformMessageId

export const clearIndicator = (
  indicators: Readonly<Record<string, WorkingIndicator>>,
  target: IndicatorTarget,
) => {
  const indicator = indicators[target.channel]
  return indicator ? bestEffort('clear', indicator.clear(target)) : Effect.void
}

export const withIndicator = <A, E, R>(
  indicator: WorkingIndicator,
  interval: Duration.Input,
  target: IndicatorTarget,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => bestEffort('clear', indicator.clear(target)))
      yield* bestEffort('show', indicator.show(target))
      // 後に足した finalizer が先に走るので、出し直しを止めてから消す。
      yield* Effect.sleep(interval).pipe(
        Effect.andThen(bestEffort('refresh', indicator.show(target))),
        Effect.forever,
        Effect.forkScoped,
      )
      return yield* body
    }),
  )
