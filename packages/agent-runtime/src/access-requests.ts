import { and, asc, eq, isNull } from 'drizzle-orm'
import { Effect } from 'effect'

import { type HeldMention, accessRequests } from './schema.ts'
import { type Access, AgentRuntimeDb, writeAccess } from './store.ts'

export type AccessRequestRow = typeof accessRequests.$inferSelect

export type AccessAnswer = Access | 'denied'

/** 受信のうち、残して流し直すのに要る部分。`InboundInput` はこれを含む */
export type HeldInput = Omit<HeldMention, 'receivedAt'> & {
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
  receivedAt: message.receivedAt.getTime(),
})

/** 待っている依頼がある部屋では、最初のメンションだけを残す */
export const holdMention = (message: HeldInput) =>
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

/** 待っているが、まだ DM に出せていない依頼 */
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

/** 待っている行にだけ答えを書き、許すなら同じトランザクションで親の会話の利用許可を書く。終わった行へは何も書かず、その行を返す。別の Agent の行には触れない */
export const answerAccessRequest = (agent: string, id: number, answer: AccessAnswer, by: string) =>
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

export const heldInput = (row: AccessRequestRow): HeldInput & { readonly mentioned: true } => ({
  channel: row.channel,
  room: row.room,
  agent: row.agent,
  ...row.mention,
  mentioned: true,
  receivedAt: new Date(row.mention.receivedAt),
})
