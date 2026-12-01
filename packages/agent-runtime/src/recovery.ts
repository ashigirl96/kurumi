import { Effect } from 'effect'

import type { Sandbox } from './sandbox.ts'
import {
  listSessionsAwaitingHandoff,
  listSessionsWithUnassignedInbound,
  listUnfinishedTurns,
  releaseAllSendingOutbound,
} from './store.ts'
import { closeTurnAs } from './turn.ts'

export const recover = (sandbox: Sandbox) =>
  Effect.gen(function* () {
    yield* sandbox.sweep.pipe(
      Effect.catchCause((cause) => Effect.logError('sandbox sweep failed', cause)),
    )
    for (const turn of yield* listUnfinishedTurns) {
      yield* closeTurnAs(
        {
          turnId: turn.id,
          sessionId: turn.sessionId,
          lastAssistantUuid: turn.lastAssistantUuid,
          silent: turn.maintenance !== null,
        },
        { _tag: 'Interrupted', reason: 'host_stopped' },
      )
    }
    yield* releaseAllSendingOutbound
    return [...(yield* listSessionsWithUnassignedInbound), ...(yield* listSessionsAwaitingHandoff)]
  })
