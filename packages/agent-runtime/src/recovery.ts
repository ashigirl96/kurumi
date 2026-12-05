import { Effect } from 'effect'

import { type IndicatorTarget, type WorkingIndicator, clearIndicator } from './indicator.ts'
import type { Sandbox } from './sandbox.ts'
import {
  listSessionsAwaitingHandoff,
  listSessionsWithUnassignedInbound,
  listUnfinishedTurns,
  releaseAllSendingOutbound,
} from './store.ts'
import { closeTurnAs } from './turn.ts'

export const recover = <E, R>(
  sandbox: Sandbox,
  /** 落ちた整理のターンの、捨てるはずだった Session の置き場所を消す */
  discardMaintenanceSession: (sessionId: string) => Effect.Effect<void, E, R>,
  indicatorOf: (target: IndicatorTarget) => WorkingIndicator | undefined = () => undefined,
) =>
  Effect.gen(function* () {
    yield* sandbox.sweep.pipe(
      Effect.catchCause((cause) => Effect.logError('sandbox sweep failed', cause)),
    )
    for (const turn of yield* listUnfinishedTurns) {
      if (turn.indicator) yield* clearIndicator(indicatorOf(turn.indicator), turn.indicator)
      yield* closeTurnAs(
        {
          turnId: turn.id,
          sessionId: turn.sessionId,
          lastAssistantUuid: turn.lastAssistantUuid,
          silent: turn.maintenance !== null,
        },
        // closing のターンは答えを書き終えているが、整理のターンは閉じた後に Memory を合わせるので、まだ終わっていない。
        turn.state === 'closing' && turn.maintenance === null
          ? { _tag: 'Completed' }
          : { _tag: 'Interrupted', reason: 'host_stopped' },
      )
      if (turn.maintenance !== null) yield* discardMaintenanceSession(turn.sessionId)
    }
    yield* releaseAllSendingOutbound
    return [...(yield* listSessionsWithUnassignedInbound), ...(yield* listSessionsAwaitingHandoff)]
  })
