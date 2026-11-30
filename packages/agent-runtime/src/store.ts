import {
  and,
  asc,
  count,
  defineRelations,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  lt,
  ne,
  notExists,
  notInArray,
  or,
} from 'drizzle-orm'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { Context, Data, Effect, Layer } from 'effect'

import * as schema from './schema.ts'
import {
  type InboundMessageId,
  type TurnId,
  type TurnState,
  access,
  accessLevels,
  inboundMessages,
  outboundMessages,
  sessions,
  toolCalls,
  turns,
} from './schema.ts'

const relations = defineRelations(schema)

export class AgentRuntimeDb extends Context.Service<
  AgentRuntimeDb,
  Effect.Success<ReturnType<typeof Drizzle.makeWithDefaults<typeof relations>>>
>()('@kurumi/agent-runtime/AgentRuntimeDb') {
  static readonly layer = Layer.effect(AgentRuntimeDb, Drizzle.makeWithDefaults({ relations }))
}

export class InboundNotAssignable extends Data.TaggedError('InboundNotAssignable')<{
  readonly requested: number
  readonly assigned: number
}> {}

export const turnTransitions = {
  queued: ['running', 'interrupted'],
  running: ['closing', 'failed', 'interrupted'],
  closing: ['completed', 'interrupted'],
  completed: [],
  failed: [],
  interrupted: [],
} as const satisfies Record<TurnState, readonly TurnState[]>

export type NewInboundMessage = Pick<
  typeof inboundMessages.$inferInsert,
  | 'channel'
  | 'conversation'
  | 'agent'
  | 'platformMessageId'
  | 'sender'
  | 'senderName'
  | 'fromUser'
  | 'conversationKind'
  | 'conversationName'
  | 'body'
  | 'receivedAt'
>

/** Session と受信を分ける単位。同じ会話でも Agent が違えば別の Session で、受信は受け取った Agent にだけ渡る。 */
export type ConversationKey = {
  readonly channel: string
  readonly conversation: string
  readonly agent: string
}

const inboundOf = (key: ConversationKey) =>
  and(
    eq(inboundMessages.channel, key.channel),
    eq(inboundMessages.conversation, key.conversation),
    eq(inboundMessages.agent, key.agent),
  )

export type Access = (typeof accessLevels)[number]

const accessOf = (key: ConversationKey) =>
  and(
    eq(access.channel, key.channel),
    eq(access.conversation, key.conversation),
    eq(access.agent, key.agent),
  )

/** 行の無い組は未許可で、undefined を返す */
export const getAccess = (key: ConversationKey) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select({ level: access.level }).from(access).where(accessOf(key))
    return row?.level
  })

/** undefined は未許可に戻し、行を消す */
export const setAccess = (key: ConversationKey, level: Access | undefined) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    if (level === undefined) {
      yield* db.delete(access).where(accessOf(key))
      return
    }
    yield* db
      .insert(access)
      .values({ ...key, level })
      .onConflictDoUpdate({
        target: [access.channel, access.conversation, access.agent],
        set: { level },
      })
  })

export const listAccess = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .select()
    .from(access)
    .orderBy(asc(access.agent), asc(access.channel), asc(access.conversation))
})

export type NewToolCall = Pick<
  typeof toolCalls.$inferInsert,
  'toolUseId' | 'turnId' | 'toolName' | 'inputSummary'
>

export const storeInbound = (
  message: NewInboundMessage &
    Partial<Pick<typeof inboundMessages.$inferInsert, 'outcome' | 'answeredAt'>>,
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const stored = yield* db
      .insert(inboundMessages)
      .values(message)
      .onConflictDoNothing()
      .returning()
    return stored[0]
  })

export const saveInbound = (message: NewInboundMessage) =>
  Effect.map(storeInbound(message), (row) => row !== undefined)

export const assignInboundToRunningTurn = (inboundId: InboundMessageId, turnId: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const assigned = yield* db
      .update(inboundMessages)
      .set({ turnId })
      .where(
        and(
          eq(inboundMessages.id, inboundId),
          isNull(inboundMessages.turnId),
          isNull(inboundMessages.outcome),
          exists(
            db
              .select({ id: turns.id })
              .from(turns)
              .where(and(eq(turns.id, turnId), eq(turns.state, 'running'))),
          ),
        ),
      )
      .returning({ id: inboundMessages.id })
    return assigned.length === 1
  })

export const interruptUnassignedInbound = (key: ConversationKey) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(inboundMessages)
      .set({ outcome: 'interrupted' })
      .where(and(inboundOf(key), isNull(inboundMessages.turnId), isNull(inboundMessages.outcome)))
  })

/** 今の利用許可では動かない、ターンに渡していないチャンネルの受信を取り消す。DM は表を見ずにいつも利用者のみ。 */
export const interruptDisallowedInbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  const allowed = db
    .select({ level: access.level })
    .from(access)
    .where(
      and(
        eq(access.channel, inboundMessages.channel),
        eq(access.conversation, inboundMessages.conversation),
        eq(access.agent, inboundMessages.agent),
        or(
          eq(access.level, 'everyone'),
          and(eq(access.level, 'user'), eq(inboundMessages.fromUser, true)),
        ),
      ),
    )
  yield* db
    .update(inboundMessages)
    .set({ outcome: 'interrupted' })
    .where(
      and(
        isNull(inboundMessages.turnId),
        isNull(inboundMessages.outcome),
        eq(inboundMessages.conversationKind, 'channel'),
        notExists(allowed),
      ),
    )
})

export const createTurn = (input: {
  readonly sessionId: string
  readonly inboundIds: readonly [InboundMessageId, ...InboundMessageId[]]
}) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [turn] = yield* tx
          .insert(turns)
          .values({ sessionId: input.sessionId, state: 'queued' })
          .returning({ id: turns.id })
        const assigned = yield* tx
          .update(inboundMessages)
          .set({ turnId: turn!.id })
          .where(
            and(
              inArray(inboundMessages.id, [...input.inboundIds]),
              isNull(inboundMessages.turnId),
              isNull(inboundMessages.outcome),
            ),
          )
          .returning({ id: inboundMessages.id })
        if (assigned.length !== input.inboundIds.length) {
          return yield* new InboundNotAssignable({
            requested: input.inboundIds.length,
            assigned: assigned.length,
          })
        }
        return turn!.id
      }),
    )
  })

type TurnTarget<From extends TurnState> = From extends TurnState
  ? (typeof turnTransitions)[From][number]
  : never

export const transitionTurn = <From extends TurnState>(
  turnId: TurnId,
  from: From,
  to: TurnTarget<From>,
  fields: Partial<Pick<typeof turns.$inferInsert, 'startedAt' | 'promptUuid'>> = {},
) =>
  Effect.gen(function* () {
    if (!(turnTransitions[from] as readonly TurnState[]).includes(to)) return false
    const db = yield* AgentRuntimeDb
    const moved = yield* db
      .update(turns)
      .set({ ...fields, state: to })
      .where(and(eq(turns.id, turnId), eq(turns.state, from)))
      .returning({ id: turns.id })
    return moved.length === 1
  })

export const recordToolCall = (call: NewToolCall) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.insert(toolCalls).values({ ...call, startedAt: new Date() })
  })

export const listInFlightTurns = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .select()
    .from(turns)
    .where(inArray(turns.state, ['running', 'closing']))
})

export const listUnfinishedTurns = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .select()
    .from(turns)
    .where(inArray(turns.state, ['queued', 'running', 'closing']))
})

export type SessionRow = typeof sessions.$inferSelect
export type InboundRow = typeof inboundMessages.$inferSelect
export type DbError = Effect.Error<ReturnType<typeof closeTurn>>
export type StoreError = DbError | InboundNotAssignable

export const findSession = (key: ConversationKey) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.channel, key.channel),
          eq(sessions.conversation, key.conversation),
          eq(sessions.agent, key.agent),
          ne(sessions.status, 'ended'),
        ),
      )
      .orderBy(asc(sessions.status))
      .limit(1)
    return row
  })

export const getSession = (id: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select().from(sessions).where(eq(sessions.id, id))
    return row
  })

export const insertSession = (session: typeof sessions.$inferInsert) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.insert(sessions).values(session).onConflictDoNothing()
  })

/** 今の Session を終わらせ、同じ会話の新しい Session を 1 つのトランザクションで作る */
export const replaceSession = (endedId: string, created: typeof sessions.$inferInsert) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.update(sessions).set({ status: 'ended' }).where(eq(sessions.id, endedId))
        yield* tx.insert(sessions).values(created)
      }),
    )
  })

export const setClaudeSessionId = (sessionId: string, claudeSessionId: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.update(sessions).set({ claudeSessionId }).where(eq(sessions.id, sessionId))
  })

export type PreviousInterruption = {
  readonly toolCalls: number
  /** 利用者へ配信済みの、エージェントが送った文の数（知らせは含めない） */
  readonly delivered: number
}

export const findPreviousInterruption = (sessionId: string, beforeTurnId: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [previous] = yield* db
      .select({ id: turns.id, state: turns.state })
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), lt(turns.id, beforeTurnId)))
      .orderBy(desc(turns.id))
      .limit(1)
    if (previous?.state !== 'interrupted') return undefined
    const [calls] = yield* db
      .select({ count: count() })
      .from(toolCalls)
      .where(eq(toolCalls.turnId, previous.id))
    const [sent] = yield* db
      .select({ count: count() })
      .from(outboundMessages)
      .where(
        and(
          eq(outboundMessages.turnId, previous.id),
          eq(outboundMessages.state, 'delivered'),
          ne(outboundMessages.kind, 'notice'),
        ),
      )
    return { toolCalls: calls!.count, delivered: sent!.count } satisfies PreviousInterruption
  })

/** `beforeTurnId` の前で completed になった最新のターン。中断されたターンは、CLI が入力を読む前に止まったことがあり、会話記録に残っているとは限らない。 */
export const findLastCompletedTurn = (sessionId: string, beforeTurnId: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({ promptUuid: turns.promptUuid, lastAssistantUuid: turns.lastAssistantUuid })
      .from(turns)
      .where(
        and(
          eq(turns.sessionId, sessionId),
          lt(turns.id, beforeTurnId),
          eq(turns.state, 'completed'),
        ),
      )
      .orderBy(desc(turns.id))
      .limit(1)
    return row
  })

export const listSessionsWithUnassignedInbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .selectDistinct({
      id: sessions.id,
      channel: sessions.channel,
      conversation: sessions.conversation,
      agent: sessions.agent,
    })
    .from(sessions)
    .innerJoin(
      inboundMessages,
      and(
        eq(inboundMessages.channel, sessions.channel),
        eq(inboundMessages.conversation, sessions.conversation),
        eq(inboundMessages.agent, sessions.agent),
      ),
    )
    .where(
      and(
        eq(sessions.status, 'active'),
        isNull(inboundMessages.turnId),
        isNull(inboundMessages.outcome),
      ),
    )
})

export const listUnassignedInbound = (key: ConversationKey) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db
      .select()
      .from(inboundMessages)
      .where(and(inboundOf(key), isNull(inboundMessages.turnId), isNull(inboundMessages.outcome)))
      .orderBy(asc(inboundMessages.id))
  })

export type NewOutbound = Pick<
  typeof outboundMessages.$inferInsert,
  'sessionId' | 'turnId' | 'kind' | 'body' | 'idempotencyKey'
>

export const insertOutbound = (message: NewOutbound) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const stored = yield* db
      .insert(outboundMessages)
      .values({ ...message, state: 'pending' })
      .onConflictDoNothing()
      .returning({ id: outboundMessages.id })
    return stored.length > 0
  })

/** 数えて入れるまでを 1 つのトランザクションで行うので、並んだ呼び出しでも上限を超えない。同じ冪等キーの再送は数えない。 */
export const insertProgress = (
  message: Omit<NewOutbound, 'turnId'> & { readonly turnId: TurnId },
  limit: number,
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [existing] = yield* tx
          .select({ id: outboundMessages.id })
          .from(outboundMessages)
          .where(eq(outboundMessages.idempotencyKey, message.idempotencyKey))
        if (existing) return 'duplicate' as const
        const [sent] = yield* tx
          .select({ count: count() })
          .from(outboundMessages)
          .where(
            and(eq(outboundMessages.turnId, message.turnId), eq(outboundMessages.kind, 'progress')),
          )
        if (sent!.count >= limit) return 'limit' as const
        yield* tx.insert(outboundMessages).values({ ...message, state: 'pending' })
        return 'stored' as const
      }),
    )
  })

export type TurnClosing = {
  readonly turnId: TurnId
  readonly sessionId: string
  readonly from: readonly ('queued' | 'running' | 'closing')[]
  readonly to: 'completed' | 'failed' | 'interrupted'
  readonly endReason: string | null
  readonly lastAssistantUuid: string | null
  readonly inboundOutcome: 'answered' | 'failed' | 'interrupted'
  readonly notice: { readonly idempotencyKey: string; readonly body: string } | null
  /** CLI が取り消した押し込みの受信。ターンの終わり方によらず interrupted にする */
  readonly cancelledInbound?: readonly InboundMessageId[]
  /** 同じトランザクションでセッションを lost にする */
  readonly lostSession?: true
}

export const closeTurn = (closing: TurnClosing) =>
  Effect.gen(function* () {
    if (
      !closing.from.every((from) =>
        (turnTransitions[from] as readonly TurnState[]).includes(closing.to),
      )
    )
      return false
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const now = new Date()
        const moved = yield* tx
          .update(turns)
          .set({
            state: closing.to,
            endedAt: now,
            endReason: closing.endReason,
            lastAssistantUuid: closing.lastAssistantUuid,
          })
          .where(and(eq(turns.id, closing.turnId), inArray(turns.state, [...closing.from])))
          .returning({ id: turns.id })
        if (moved.length === 0) return false
        yield* tx
          .update(inboundMessages)
          .set({
            outcome: closing.inboundOutcome,
            answeredAt: closing.inboundOutcome === 'answered' ? now : null,
          })
          .where(eq(inboundMessages.turnId, closing.turnId))
        if (closing.cancelledInbound?.length) {
          yield* tx
            .update(inboundMessages)
            .set({ outcome: 'interrupted', answeredAt: null })
            .where(inArray(inboundMessages.id, [...closing.cancelledInbound]))
        }
        if (closing.lostSession) {
          yield* tx
            .update(sessions)
            .set({ status: 'lost' })
            .where(and(eq(sessions.id, closing.sessionId), eq(sessions.status, 'active')))
        }
        if (closing.notice) {
          yield* tx
            .insert(outboundMessages)
            .values({
              sessionId: closing.sessionId,
              turnId: closing.turnId,
              kind: 'notice',
              body: closing.notice.body,
              idempotencyKey: closing.notice.idempotencyKey,
              state: 'pending',
            })
            .onConflictDoNothing()
        }
        return true
      }),
    )
  })

/** `skipSessions` のセッションの行は選ばない。選ぶのはセッションごとに id の最も小さい行なので、セッションの中の順は崩れない。 */
export const claimNextOutbound = (skipSessions: readonly string[]) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [next] = yield* db
      .select({
        id: outboundMessages.id,
        channel: sessions.channel,
        conversation: sessions.conversation,
        agent: sessions.agent,
        sessionId: outboundMessages.sessionId,
        turnId: outboundMessages.turnId,
        kind: outboundMessages.kind,
        body: outboundMessages.body,
      })
      .from(outboundMessages)
      .innerJoin(sessions, eq(sessions.id, outboundMessages.sessionId))
      .where(
        and(
          eq(outboundMessages.state, 'pending'),
          notInArray(outboundMessages.sessionId, [...skipSessions]),
        ),
      )
      .orderBy(asc(outboundMessages.id))
      .limit(1)
    if (!next) return undefined
    const claimed = yield* db
      .update(outboundMessages)
      .set({ state: 'sending' })
      .where(and(eq(outboundMessages.id, next.id), eq(outboundMessages.state, 'pending')))
      .returning({ id: outboundMessages.id })
    return claimed.length === 1 ? next : undefined
  })

export const releaseAllSendingOutbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  yield* db
    .update(outboundMessages)
    .set({ state: 'pending' })
    .where(eq(outboundMessages.state, 'sending'))
})

const moveOutbound = (id: number, from: 'sending', to: 'delivered' | 'pending' | 'failed') =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(outboundMessages)
      .set({ state: to })
      .where(and(eq(outboundMessages.id, id), eq(outboundMessages.state, from)))
  })

export const markDelivered = (id: number) => moveOutbound(id, 'sending', 'delivered')

export const releaseOutbound = (id: number) => moveOutbound(id, 'sending', 'pending')

export const markUndeliverable = (id: number) => moveOutbound(id, 'sending', 'failed')
