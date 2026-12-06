import { Effect } from 'effect'

import {
  type IndicatorTarget,
  type WorkingIndicator,
  clearIndicator,
} from '../channel/indicator.ts'
import type { Sandbox } from '../sandbox/agent-sandbox.ts'
import {
  closeTurn,
  listSessionsAwaitingHandoff,
  listSessionsWithUnassignedInbound,
  listUnfinishedTurns,
  releaseAllSendingOutbound,
} from '../store.ts'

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
      yield* closeTurn(turn.id, { _tag: 'Interrupted', reason: 'host_stopped' })
      if (turn.maintenance !== null) yield* discardMaintenanceSession(turn.sessionId)
    }
    yield* releaseAllSendingOutbound
    return [...(yield* listSessionsWithUnassignedInbound), ...(yield* listSessionsAwaitingHandoff)]
  })
