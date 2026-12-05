import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import {
  type ConversationId,
  controlRequests,
  conversations,
  inboundMessages,
  sessions,
} from '../schema.ts'
import { AgentRuntimeDb, awaitingHandoff } from '../store.ts'

export type StopTarget = { readonly conversationId: ConversationId } | { readonly agent: string }

const conversationsOf = (db: Effect.Success<typeof AgentRuntimeDb>, target: StopTarget) =>
  db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      'agent' in target
        ? eq(conversations.agent, target.agent)
        : eq(conversations.id, target.conversationId),
    )

/** まだターンに渡していない受信を取り消す。残しただけの発言は、取り消しの対象ではない */
export const interruptUnassignedInbound = (target: StopTarget) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(inboundMessages)
      .set({ outcome: 'interrupted' })
      .where(
        and(
          inArray(inboundMessages.conversationId, conversationsOf(db, target)),
          eq(inboundMessages.wakes, true),
          isNull(inboundMessages.turnId),
          isNull(inboundMessages.outcome),
        ),
      )
  })

export type NewControlRequest = Pick<
  typeof controlRequests.$inferInsert,
  'kind' | 'agent' | 'conversationId' | 'sessionId'
>

export const addControlRequest = (request: NewControlRequest) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .insert(controlRequests)
      .values({ ...request, requestedAt: new Date() })
      .returning()
    return row!
  })

type ControlRow = typeof controlRequests.$inferSelect

export type ControlRequest =
  | (Omit<ControlRow, 'kind'> & { readonly kind: 'stop' })
  | (Omit<ControlRow, 'kind' | 'conversationId' | 'sessionId'> & {
      readonly kind: 'reset'
      readonly conversationId: ConversationId
      readonly sessionId: string
    })

const toControlRequest = ({
  kind,
  conversationId,
  sessionId,
  ...row
}: ControlRow): ControlRequest => {
  if (kind === 'stop') return { ...row, kind, conversationId, sessionId }
  // 表の CHECK が、やり直しの行に会話と Session を持たせている。
  if (conversationId === null || sessionId === null)
    throw new Error(`reset request ${row.id} has no session`)
  return { ...row, kind, conversationId, sessionId }
}

export const listPendingControlRequests = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  const rows = yield* db
    .select()
    .from(controlRequests)
    .where(isNull(controlRequests.handledAt))
    .orderBy(asc(controlRequests.id))
  return rows.map(toControlRequest)
})

export const markControlHandled = (id: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(controlRequests)
      .set({ handledAt: new Date() })
      .where(eq(controlRequests.id, id))
  })

/** 停止の要求が届いた会話の Handoff を、まだ始まっていなくても消化したものにし、後で動かさない */
export const consumeHandoff = (target: StopTarget) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(sessions)
      .set({ branch: sql`json_remove(${sessions.branch}, '$.handoff')` })
      .where(
        and(awaitingHandoff(db), inArray(sessions.conversationId, conversationsOf(db, target))),
      )
  })
