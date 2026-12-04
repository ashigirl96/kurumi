import { and, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { Effect } from 'effect'

import {
  accessRequests,
  controlRequests,
  conversations,
  gatewayRequests,
  inboundMessages,
  memoryConsolidations,
  occurrences,
  outboundMessages,
  outboundPosts,
  scheduleCards,
  scheduleNotices,
  schedules,
  sessions,
  toolCalls,
  turns,
} from './schema.ts'
import { AgentRuntimeDb } from './store.ts'

/**
 * Agent の会話・Session・ターン・送受信・予定・記録の行を、外部キーの子から先に消す。
 * Host がまだ処理していない Agent 全体の停止の要求だけは残す。1 つのトランザクションなので、途中で落ちれば何も消えず、流し直すと同じ結果になる。無い Agent には何もしない。
 */
export const deleteAgentRows = (agent: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const conversationIds = tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(eq(conversations.agent, agent))
        const sessionIds = tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(inArray(sessions.conversationId, conversationIds))
        const turnIds = tx
          .select({ id: turns.id })
          .from(turns)
          .where(inArray(turns.sessionId, sessionIds))
        const scheduleIds = tx
          .select({ id: schedules.id })
          .from(schedules)
          .where(eq(schedules.agent, agent))
        yield* tx.delete(toolCalls).where(inArray(toolCalls.turnId, turnIds))
        yield* tx
          .delete(gatewayRequests)
          .where(or(eq(gatewayRequests.agent, agent), inArray(gatewayRequests.turnId, turnIds)))
        yield* tx
          .delete(scheduleCards)
          .where(
            or(
              inArray(scheduleCards.scheduleId, scheduleIds),
              inArray(scheduleCards.turnId, turnIds),
            ),
          )
        yield* tx
          .delete(outboundPosts)
          .where(inArray(outboundPosts.conversationId, conversationIds))
        yield* tx
          .delete(outboundMessages)
          .where(
            or(
              inArray(outboundMessages.sessionId, sessionIds),
              inArray(outboundMessages.scheduleId, scheduleIds),
            ),
          )
        yield* tx
          .delete(inboundMessages)
          .where(inArray(inboundMessages.conversationId, conversationIds))
        yield* tx.delete(occurrences).where(inArray(occurrences.scheduleId, scheduleIds))
        yield* tx.delete(scheduleNotices).where(inArray(scheduleNotices.scheduleId, scheduleIds))
        yield* tx.delete(schedules).where(eq(schedules.agent, agent))
        // 外部キーで会話の行は消すが、Host がまだ見ていない Agent 全体の停止は残し、動いているターンを止めさせる。
        yield* tx
          .delete(controlRequests)
          .where(
            or(
              and(eq(controlRequests.agent, agent), isNotNull(controlRequests.handledAt)),
              inArray(controlRequests.conversationId, conversationIds),
            ),
          )
        yield* tx.delete(turns).where(inArray(turns.sessionId, sessionIds))
        yield* tx.delete(sessions).where(inArray(sessions.conversationId, conversationIds))
        yield* tx.delete(conversations).where(eq(conversations.agent, agent))
        yield* tx.delete(accessRequests).where(eq(accessRequests.agent, agent))
        yield* tx.delete(memoryConsolidations).where(eq(memoryConsolidations.agent, agent))
      }),
    )
  })
