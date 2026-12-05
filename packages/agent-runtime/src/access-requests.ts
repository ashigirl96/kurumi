import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { type HeldMention, type JoinedBy, accessRequests } from './schema.ts'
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

const waitingKey = [accessRequests.channel, accessRequests.agent, accessRequests.room]
const waiting = sql`${accessRequests.answer} is null`

/** 加わったときの依頼を待つ間なら、最初のメンションをその依頼に残す */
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
      .onConflictDoUpdate({
        target: waitingKey,
        targetWhere: waiting,
        set: { mention: sql`excluded.mention` },
        setWhere: isNull(accessRequests.mention),
      })
  })

export type JoinInput = JoinedBy & {
  readonly channel: string
  readonly agent: string
  readonly room: string
}

/** 答えを待つ依頼がすでにあれば作らず、false を返す */
export const requestOnJoin = (join: JoinInput) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const inserted = yield* db
      .insert(accessRequests)
      .values({
        channel: join.channel,
        agent: join.agent,
        room: join.room,
        joined: join.inviter === undefined ? {} : { inviter: join.inviter },
        createdAt: new Date(),
      })
      .onConflictDoNothing({ target: waitingKey, where: waiting })
      .returning({ id: accessRequests.id })
    return inserted.length > 0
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

export const heldInput = (
  row: AccessRequestRow,
  held: HeldMention,
): HeldInput & { readonly mentioned: true } => {
  const { receivedAtMs, ...mention } = held
  return {
    channel: row.channel,
    room: row.room,
    agent: row.agent,
    ...mention,
    mentioned: true,
    receivedAt: new Date(receivedAtMs),
  }
}
