import { asc, eq } from 'drizzle-orm'
import { Effect } from 'effect'

import { postTarget, placeOf } from './conversation-place.ts'
import { type TurnId, conversations, inboundMessages, sessions, turns } from './schema.ts'
import { AgentRuntimeDb } from './store.ts'

/** Turn が走る会話と、その Turn を起こした受信の送り手。承認を、どの会話の誰の依頼か示すために使う */
export type TurnOrigin = {
  readonly channel: string
  readonly room: string
  /** スレッドの会話なら、根の発言の id */
  readonly threadRoot: string | undefined
  readonly kind: 'dm' | 'channel'
  /** 返事が出る先のスレッドの根。スレッドの会話でなくても、チャンネルでは受信の下に返事が出る */
  readonly anchor: string | undefined
  /** 受信を持たない Turn では無い */
  readonly requester: { readonly id: string; readonly name: string } | undefined
}

export const turnOrigin = (turnId: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({
        channel: conversations.channel,
        room: conversations.room,
        threadRoot: conversations.threadRoot,
        kind: conversations.kind,
        anchor: turns.indicatorAnchor,
      })
      .from(turns)
      .innerJoin(sessions, eq(sessions.id, turns.sessionId))
      .innerJoin(conversations, eq(conversations.id, sessions.conversationId))
      .where(eq(turns.id, turnId))
    if (!row) return undefined
    const [sender] = yield* db
      .select({ id: inboundMessages.sender, name: inboundMessages.senderName })
      .from(inboundMessages)
      .where(eq(inboundMessages.turnId, turnId))
      .orderBy(asc(inboundMessages.id))
      .limit(1)
    return {
      channel: row.channel,
      room: row.room,
      threadRoot: postTarget(placeOf(row.threadRoot)),
      kind: row.kind,
      anchor: row.anchor ?? undefined,
      requester: sender && { id: sender.id, name: sender.name ?? sender.id },
    } satisfies TurnOrigin
  })
