import { Effect } from 'effect'

import { type DraftPad, removeDraft } from './draft.ts'
import { type WorkingIndicator, clearIndicator } from './indicator.ts'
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
  indicators: Readonly<Record<string, WorkingIndicator>> = {},
  drafts: Readonly<Record<string, DraftPad>> = {},
) =>
  Effect.gen(function* () {
    yield* sandbox.sweep.pipe(
      Effect.catchCause((cause) => Effect.logError('sandbox sweep failed', cause)),
    )
    for (const turn of yield* listUnfinishedTurns) {
      if (turn.indicator) yield* clearIndicator(indicators, turn.indicator)
      if (turn.draft) yield* removeDraft(drafts, turn.draft.target, turn.draft.id)
      yield* closeTurnAs(
        {
          turnId: turn.id,
          sessionId: turn.sessionId,
          lastAssistantUuid: turn.lastAssistantUuid,
          silent: turn.maintenance !== null,
        },
        { _tag: 'Interrupted', reason: 'host_stopped' },
      )
      if (turn.maintenance !== null) yield* discardMaintenanceSession(turn.sessionId)
    }
    yield* releaseAllSendingOutbound
    return [...(yield* listSessionsWithUnassignedInbound), ...(yield* listSessionsAwaitingHandoff)]
  })
