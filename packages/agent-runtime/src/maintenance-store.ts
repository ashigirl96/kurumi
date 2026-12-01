import { and, asc, desc, eq, exists, gt, isNotNull, lte, max, ne, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import {
  type ConversationId,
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

/** 重なって次の夜にやり直す統合は、Digest の読み始め（lastMerged）に数えない */
export const consolidationState = (agent: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select()
      .from(memoryConsolidations)
      .where(eq(memoryConsolidations.agent, agent))
    const latest = (picked: typeof rows) => Math.max(0, ...picked.map((r) => r.endedAt.getTime()))
    return {
      lastAttempt: latest(rows),
      lastMerged: latest(rows.filter((r) => r.outcome === 'merged')),
    }
  })

/** `since`（ms）より後に作られた Digest を、会話ごとの最新の版だけ、会話の名前を添えて返す */
export const listDigestsSince = (agent: string, since: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select({ digest: digests, conversation: conversations })
      .from(digests)
      .innerJoin(conversations, eq(conversations.id, digests.conversationId))
      .where(and(eq(conversations.agent, agent), gt(digests.createdAt, new Date(since))))
      .orderBy(desc(digests.version))
    const latest = new Map<ConversationId, (typeof rows)[number]>()
    for (const row of rows)
      if (!latest.has(row.conversation.id)) latest.set(row.conversation.id, row)
    return [...latest.values()].toSorted(
      (a, b) => a.digest.createdAt.getTime() - b.digest.createdAt.getTime(),
    )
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
