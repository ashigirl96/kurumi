import { and, asc, desc, eq, exists, gt, isNotNull, lte, max, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { Effect } from 'effect'

import {
  type ConversationId,
  InboundMessageId,
  type MaintenanceReason,
  type TurnId,
  conversations,
  digestDeliveries,
  digests,
  inboundMessages,
  memoryConsolidations,
  outboundMessages,
  sessions,
  turns,
} from './schema.ts'
import {
  type ConversationRow,
  type SessionRow,
  AgentRuntimeDb,
  allowedConversation,
  forkPointOf,
  findLastCompletedTurn,
} from './store.ts'

export const createMaintenanceTurn = (sessionId: string, reason: MaintenanceReason) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [turn] = yield* db
      .insert(turns)
      .values({ sessionId, state: 'queued', maintenance: reason })
      .returning({ id: turns.id })
    return turn!.id
  })

export type DigestRow = typeof digests.$inferSelect

/** 1 つの整理のターンが残せる Digest は 1 つで、2 度目は 'duplicate' */
export const insertDigest = (input: {
  readonly turnId: TurnId
  readonly conversationId: ConversationId
  readonly afterReset: number
  readonly headline: string
  readonly body: string
}) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [latest] = yield* tx
          .select({ version: max(digests.version) })
          .from(digests)
          .where(eq(digests.conversationId, input.conversationId))
        const stored = yield* tx
          .insert(digests)
          .values({ ...input, version: (latest?.version ?? 0) + 1, createdAt: new Date() })
          .onConflictDoNothing({ target: digests.turnId })
          .returning({ version: digests.version })
        return stored[0] ? ('stored' as const) : ('duplicate' as const)
      }),
    )
  })

/** その会話の、`afterReset` 回目のやり直しの後で最新の Digest。`until`（ms）があれば、それまでに作られたものに限る */
export const findLatestDigest = (
  conversationId: ConversationId,
  afterReset: number,
  until?: number,
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select()
      .from(digests)
      .where(
        and(
          eq(digests.conversationId, conversationId),
          eq(digests.afterReset, afterReset),
          until === undefined ? undefined : lte(digests.createdAt, new Date(until)),
        ),
      )
      .orderBy(desc(digests.version))
      .limit(1)
    return row
  })

export type MaintenanceState = {
  /** 今のやり直しの後で、最後に受信か送信があった時刻（ms） */
  readonly lastActivity: number
  /** 整理のターンを最後に始めた時刻（ms）。ホストが止まって中断されたものは数えない */
  readonly lastAttempt: number
}

/** 利用許可があり、今のやり直しの後に答えを返した受信がある会話。整理するものがあるのはここだけ */
export const listMaintainable = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .select()
    .from(conversations)
    .where(
      and(
        allowedConversation(db),
        exists(
          db
            .select({ one: sql`1` })
            .from(inboundMessages)
            .where(
              and(
                eq(inboundMessages.conversationId, conversations.id),
                eq(inboundMessages.afterReset, conversations.resets),
                eq(inboundMessages.outcome, 'answered'),
              ),
            ),
        ),
      ),
    )
})

export const maintenanceState = (conversation: ConversationRow) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [received] = yield* db
      .select({ at: max(inboundMessages.receivedAt) })
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.conversationId, conversation.id),
          eq(inboundMessages.afterReset, conversation.resets),
        ),
      )
    const [sent] = yield* db
      .select({ at: max(outboundMessages.createdAt) })
      .from(outboundMessages)
      .innerJoin(sessions, eq(sessions.id, outboundMessages.sessionId))
      .where(
        and(
          eq(sessions.conversationId, conversation.id),
          eq(sessions.afterReset, conversation.resets),
          ne(outboundMessages.kind, 'notice'),
        ),
      )
    const [attempt] = yield* db
      .select({ at: sql<number | null>`max(coalesce(${turns.startedAt}, ${turns.endedAt}))` })
      .from(turns)
      .innerJoin(sessions, eq(sessions.id, turns.sessionId))
      .where(
        and(
          eq(sessions.conversationId, conversation.id),
          isNotNull(turns.maintenance),
          // Memory の統合は Agent の仕事で、どの会話の整理でもない。
          ne(turns.maintenance, 'memory'),
          or(ne(turns.state, 'interrupted'), ne(turns.endReason, 'host_stopped')),
        ),
      )
    return {
      lastActivity: Math.max(received?.at?.getTime() ?? 0, sent?.at?.getTime() ?? 0),
      lastAttempt: attempt?.at ?? 0,
    } satisfies MaintenanceState
  })

/** 今の Session の、これまでに終わった最後のターンから fork する手がかり。分岐点が無ければ undefined */
export const findMaintenanceFork = (session: SessionRow) =>
  Effect.map(findLastCompletedTurn(session.id), (turn) => forkPointOf(session, turn))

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

export type ThreadDigestEntry = {
  readonly conversationId: ConversationId
  readonly room: string
  readonly threadRoot: string
  readonly version: number
  readonly headline: string
  readonly body: string
}

/** 親の会話の Session にまだ渡していない、同じ親のスレッドの最新の Digest。古い更新から `limit` 件と、残りの数 */
export const pendingThreadDigests = (session: SessionRow, limit: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select({
        conversationId: digests.conversationId,
        room: conversations.room,
        threadRoot: conversations.threadRoot,
        version: digests.version,
        headline: digests.headline,
        body: digests.body,
        createdAt: digests.createdAt,
        delivered: digestDeliveries.version,
      })
      .from(digests)
      .innerJoin(conversations, eq(conversations.id, digests.conversationId))
      .leftJoin(
        digestDeliveries,
        and(
          eq(digestDeliveries.conversationId, digests.conversationId),
          eq(digestDeliveries.sessionId, session.id),
        ),
      )
      .where(eq(conversations.parentId, session.conversationId))
      .orderBy(asc(digests.version))
    const latest = new Map<ConversationId, (typeof rows)[number]>()
    for (const row of rows) latest.set(row.conversationId, row)
    const undelivered = [...latest.values()]
      .filter((row) => row.version > (row.delivered ?? 0))
      .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    return {
      entries: undelivered.slice(0, limit),
      rest: Math.max(0, undelivered.length - limit),
    }
  })

export const markDigestsDelivered = (sessionId: string, entries: readonly ThreadDigestEntry[]) =>
  Effect.gen(function* () {
    if (entries.length === 0) return
    const db = yield* AgentRuntimeDb
    yield* db
      .insert(digestDeliveries)
      .values(
        entries.map((e) => ({ sessionId, conversationId: e.conversationId, version: e.version })),
      )
      .onConflictDoUpdate({
        target: [digestDeliveries.sessionId, digestDeliveries.conversationId],
        set: { version: sql`excluded.version` },
      })
  })
