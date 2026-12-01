import { and, asc, eq, gt, isNotNull, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { Effect } from 'effect'

import {
  type ConversationId,
  InboundMessageId,
  type MaintenanceReason,
  conversations,
  inboundMessages,
  memoryConsolidations,
  outboundMessages,
  sessions,
  turns,
} from './schema.ts'
import { type ConversationRow, AgentRuntimeDb } from './store.ts'

export const createMaintenanceTurn = (sessionId: string, reason: MaintenanceReason) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [turn] = yield* db
      .insert(turns)
      .values({ sessionId, state: 'queued', maintenance: reason })
      .returning({ id: turns.id })
    return turn!.id
  })

export const insertConsolidation = (row: typeof memoryConsolidations.$inferInsert) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.insert(memoryConsolidations).values(row)
  })

export type HistoryPosition = { readonly inbound: number; readonly outbound: number }

/** 重なって次の夜にやり直す統合は、読み始めの位置（from）に数えない */
export const consolidationState = (agent: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select()
      .from(memoryConsolidations)
      .where(eq(memoryConsolidations.agent, agent))
    const merged = rows
      .filter((r) => r.outcome === 'merged')
      .toSorted((a, b) => a.endedAt.getTime() - b.endedAt.getTime())
      .at(-1)
    return {
      lastAttempt: Math.max(0, ...rows.map((r) => r.endedAt.getTime())),
      from: {
        inbound: merged?.lastInboundId ?? 0,
        outbound: merged?.lastOutboundId ?? 0,
      } satisfies HistoryPosition,
    }
  })

export type SourceMessage = {
  readonly from: 'user' | 'agent'
  readonly name: string | null
  readonly text: string
  readonly at: Date
}

/**
 * `from` より後の、利用許可がある会話の History のうち、許可のある人の受信とエージェントが送り終えた返事を、古い順に `limit` 件まで。
 * 会話ごとにまとめて返し、渡した最後の受信と送信の位置を添える。
 */
export const historySince = (agent: string, from: HistoryPosition, limit: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const parent = alias(conversations, 'parent')
    const parentOf = eq(parent.id, sql`coalesce(${conversations.parentId}, ${conversations.id})`)
    const received = yield* db
      .select({
        id: inboundMessages.id,
        conversation: conversations,
        name: inboundMessages.senderName,
        text: inboundMessages.body,
        at: inboundMessages.receivedAt,
      })
      .from(inboundMessages)
      .innerJoin(conversations, eq(conversations.id, inboundMessages.conversationId))
      .innerJoin(parent, parentOf)
      .where(
        and(
          eq(conversations.agent, agent),
          gt(inboundMessages.id, InboundMessageId(from.inbound)),
          or(
            eq(parent.access, 'everyone'),
            and(eq(parent.access, 'user'), eq(inboundMessages.fromUser, true)),
          ),
        ),
      )
      .orderBy(asc(inboundMessages.id))
    const sent = yield* db
      .select({
        id: outboundMessages.id,
        state: outboundMessages.state,
        conversation: conversations,
        text: outboundMessages.body,
        at: outboundMessages.createdAt,
      })
      .from(outboundMessages)
      .innerJoin(sessions, eq(sessions.id, outboundMessages.sessionId))
      .innerJoin(conversations, eq(conversations.id, sessions.conversationId))
      .innerJoin(parent, parentOf)
      .where(
        and(
          eq(conversations.agent, agent),
          gt(outboundMessages.id, from.outbound),
          ne(outboundMessages.kind, 'notice'),
          isNotNull(parent.access),
        ),
      )
      .orderBy(asc(outboundMessages.id))
    // まだ送っている返事より後は、次の統合に回す。位置を越えると、送り終えても読まれない。
    const sending = sent.findIndex((o) => o.state === 'pending' || o.state === 'sending')
    const settled = (sending < 0 ? sent : sent.slice(0, sending)).filter(
      (o) => o.state === 'delivered',
    )
    // 受信と送信をそれぞれ id の順のまま時刻で合わせるので、渡した分はどちらも id の頭からの連なりになり、位置で続きを表せる。
    const picked: { readonly conversation: ConversationRow; readonly message: SourceMessage }[] = []
    let i = 0
    let j = 0
    while (picked.length < limit && (i < received.length || j < settled.length)) {
      const r = received[i]
      const o = settled[j]
      if (o && (!r || o.at.getTime() < r.at.getTime())) {
        picked.push({
          conversation: o.conversation,
          message: { from: 'agent', name: null, text: o.text, at: o.at },
        })
        j++
      } else if (r) {
        picked.push({
          conversation: r.conversation,
          message: { from: 'user', name: r.name, text: r.text, at: r.at },
        })
        i++
      }
    }
    const grouped = new Map<
      ConversationId,
      { conversation: ConversationRow; messages: SourceMessage[] }
    >()
    for (const { conversation, message } of picked) {
      const group = grouped.get(conversation.id) ?? { conversation, messages: [] }
      group.messages.push(message)
      grouped.set(conversation.id, group)
    }
    return {
      sources: [...grouped.values()].map((g) => ({
        conversation: g.conversation,
        messages: g.messages.toSorted((a, b) => a.at.getTime() - b.at.getTime()),
      })),
      position: {
        inbound: received[i - 1]?.id ?? from.inbound,
        outbound: settled[j - 1]?.id ?? from.outbound,
      } satisfies HistoryPosition,
    }
  })
