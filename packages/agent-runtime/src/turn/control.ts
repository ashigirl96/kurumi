import { Effect, type Scope } from 'effect'

import type { ConversationId } from '../schema.ts'
import { newSessionRow } from '../session-setup.ts'
import {
  type AgentRuntimeDb,
  type ConversationRow,
  type DbError,
  type SessionRow,
  getSession,
  replaceSession,
} from '../store.ts'
import {
  type ControlRequest,
  consumeHandoff,
  interruptUnassignedInbound,
  listPendingControlRequests,
  markControlHandled,
} from './control-store.ts'

export type RequestKinds = 'stops' | 'all'

export const makeControl = (deps: {
  readonly scope: Scope.Scope
  readonly stopTurnOf: (conversationId: ConversationId) => Effect.Effect<unknown>
  readonly stopTurnsOfAgent: (agent: string) => Effect.Effect<unknown>
  readonly agentAddedSince: (agent: string, at: Date) => boolean
  readonly ensureSession: (
    conversation: ConversationRow,
  ) => Effect.Effect<SessionRow, DbError, AgentRuntimeDb>
  readonly kick: (session: SessionRow) => Effect.Effect<void>
}) => {
  // やり直しの間に届いた受信は、終える Session のターンに渡さず、やり直した後の Session が答える。
  const heldForReset = new Map<ConversationId, number>()
  const holdForReset = (key: ConversationId) =>
    void heldForReset.set(key, (heldForReset.get(key) ?? 0) + 1)
  const releaseAfterReset = (key: ConversationId) => {
    const count = (heldForReset.get(key) ?? 1) - 1
    if (count <= 0) heldForReset.delete(key)
    else heldForReset.set(key, count)
  }

  // 要求の行が指す Session を終えるので、同じ要求を 2 度処理しても、終わった Session には何も起きない。
  const resetSession = (sessionId: string) =>
    Effect.gen(function* () {
      const current = yield* getSession(sessionId)
      if (current?.status !== 'active') return
      const { conversation } = current
      yield* deps.stopTurnOf(conversation.id)
      yield* replaceSession(current.id, newSessionRow(conversation.id))
      yield* deps.kick(yield* deps.ensureSession(conversation))
    })

  // 止めたターンの後に、待ちの受信が回らないよう、止めるより先に受信を取り消す。
  const stopAgent = (agent: string) =>
    Effect.gen(function* () {
      yield* interruptUnassignedInbound({ agent })
      yield* consumeHandoff({ agent })
      yield* deps.stopTurnsOfAgent(agent)
    })

  const handleRequest = (request: ControlRequest) =>
    Effect.gen(function* () {
      if (request.kind === 'reset') yield* resetSession(request.sessionId)
      // 消された Agent の名前で足し直した Agent には、足す前に書かれた停止は効かせない。
      else if (request.conversationId === null) {
        if (!deps.agentAddedSince(request.agent, request.requestedAt))
          yield* stopAgent(request.agent)
      } else {
        yield* interruptUnassignedInbound({ conversationId: request.conversationId })
        yield* consumeHandoff({ conversationId: request.conversationId })
        yield* deps.stopTurnOf(request.conversationId)
      }
    })

  // やり直しは別のファイバーで進め、Agent の停止などを待たせない。
  const resetting = new Set<number>()
  const handleRequests = (kinds: RequestKinds) =>
    Effect.gen(function* () {
      for (const request of yield* listPendingControlRequests) {
        if (request.kind !== 'reset') {
          yield* handleRequest(request)
          yield* markControlHandled(request.id)
        } else if (kinds === 'all' && !resetting.has(request.id)) {
          resetting.add(request.id)
          holdForReset(request.conversationId)
          yield* handleRequest(request).pipe(
            Effect.andThen(markControlHandled(request.id)),
            Effect.catchCause((cause) => Effect.logError('reset failed', cause)),
            Effect.ensuring(
              Effect.sync(() => {
                resetting.delete(request.id)
                releaseAfterReset(request.conversationId)
              }),
            ),
            Effect.forkIn(deps.scope),
          )
        }
      }
    })

  return {
    handleRequests,
    stopAgent,
    isHeldForReset: (key: ConversationId) => heldForReset.has(key),
  }
}
