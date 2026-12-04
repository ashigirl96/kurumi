import { and, asc, eq, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { type HeldMention, accessRequests } from './schema.ts'
import { type Access, AgentRuntimeDb, writeAccess } from './store.ts'

export type AccessRequestRow = typeof accessRequests.$inferSelect

export type AccessAnswer = Access | 'denied'

export type HeldInput = Omit<HeldMention, 'receivedAtMs'> & {
  readonly channel: string
  readonly room: string
  readonly agent: string
  readonly receivedAt: Date
}

const heldOf = (message: HeldInput): HeldMention => ({
  threadRoot: message.threadRoot,
  platformMessageId: message.platformMessageId,
  sender: message.sender,
  senderName: message.senderName,
  fromUser: message.fromUser,
  conversationKind: message.conversationKind,
  conversationName: message.conversationName,
  body: message.body,
  ...(message.attachments?.length && { attachments: message.attachments }),
  receivedAtMs: message.receivedAt.getTime(),
})

export const holdFirstMention = (message: HeldInput) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .insert(accessRequests)
      .values({
        channel: message.channel,
        agent: message.agent,
        room: message.room,
        mention: heldOf(message),
        createdAt: new Date(),
      })
      .onConflictDoNothing()
  })

export const listUnannounced = (agent: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db
      .select()
      .from(accessRequests)
      .where(
        and(
          eq(accessRequests.agent, agent),
          isNull(accessRequests.answer),
          isNull(accessRequests.dmTs),
        ),
      )
      .orderBy(asc(accessRequests.id))
  })

export const markAnnounced = (id: number, dmTs: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.update(accessRequests).set({ dmTs }).where(eq(accessRequests.id, id))
  })

export const answerAccessRequestOnce = (
  agent: string,
  id: number,
  answer: AccessAnswer,
  by: string,
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [written] = yield* tx
          .update(accessRequests)
          .set({ answer, answeredBy: by, answeredAt: new Date() })
          .where(
            and(
              eq(accessRequests.id, id),
              eq(accessRequests.agent, agent),
              isNull(accessRequests.answer),
            ),
          )
          .returning()
        if (written && answer !== 'denied') yield* writeAccess(tx, written, answer)
      }),
    )
    const [row] = yield* db
      .select()
      .from(accessRequests)
      .where(and(eq(accessRequests.id, id), eq(accessRequests.agent, agent)))
    return row
  })

export const heldInput = (row: AccessRequestRow): HeldInput & { readonly mentioned: true } => {
  const { receivedAtMs, ...mention } = row.mention
  return {
    channel: row.channel,
    room: row.room,
    agent: row.agent,
    ...mention,
    mentioned: true,
    receivedAt: new Date(receivedAtMs),
  }
}
