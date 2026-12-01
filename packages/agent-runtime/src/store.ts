import {
  and,
  asc,
  count,
  countDistinct,
  defineRelations,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { alias } from 'drizzle-orm/sqlite-core'
import { Context, Data, Effect, Layer } from 'effect'

import * as schema from './schema.ts'
import {
  type ConversationId,
  type ConversationStyle,
  type ForkPoint,
  type ForkSpec,
  type InboundMessageId,
  type MaintenanceReason,
  TurnId,
  type TurnState,
  accessLevels,
  controlRequests,
  conversations,
  digestDeliveries,
  digests,
  inboundMessages,
  memoryConsolidations,
  outboundMessages,
  outboundPosts,
  sessions,
  threadOrigins,
  toolCalls,
  turns,
  unfinishedTurnStates,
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

const resetsOf = (conversationId: ConversationId | number) =>
  sql<number>`(select ${conversations.resets} from ${conversations} where ${conversations.id} = ${conversationId})`

export type NewInboundMessage = Pick<
  typeof inboundMessages.$inferInsert,
  | 'conversationId'
  | 'platformMessageId'
  | 'sender'
  | 'senderName'
  | 'fromUser'
  | 'mentioned'
  | 'wakes'
  | 'body'
  | 'receivedAt'
>

export type ConversationRow = typeof conversations.$inferSelect

/** 同じ部屋でも Agent が違えば別の会話で、受信は受け取った Agent にだけ渡る */
export type ParentKey = {
  readonly channel: string
  readonly agent: string
  readonly room: string
}

export type Access = (typeof accessLevels)[number]

const conversationOf = (key: ParentKey, threadRoot: string) =>
  and(
    eq(conversations.channel, key.channel),
    eq(conversations.agent, key.agent),
    eq(conversations.room, key.room),
    eq(conversations.threadRoot, threadRoot),
  )

const parentOf = (key: ParentKey) => conversationOf(key, '')

export const findParent = (key: ParentKey) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select().from(conversations).where(parentOf(key))
    return row
  })

export const findThread = (key: ParentKey, threadRoot: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select().from(conversations).where(conversationOf(key, threadRoot))
    return row
  })

/** 親の会話の型の初期値。DM はいつも流れで、チャンネルは、利用者が選ぶまでスレッドである */
export const defaultStyle = (kind: ConversationRow['kind']) =>
  kind === 'dm' ? 'timeline' : 'threads'

/** 部屋の名前は、Host が動く間は覚えた値が、再起動の後は引き直した値が渡るので、既にある行でも更新する */
export const ensureParent = (input: ParentKey & Pick<ConversationRow, 'kind' | 'name'>) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const dm = input.kind === 'dm'
    const [row] = yield* db
      .insert(conversations)
      .values({
        ...input,
        threadRoot: '',
        style: defaultStyle(input.kind),
        access: dm ? 'user' : null,
      })
      .onConflictDoUpdate({
        target: [
          conversations.channel,
          conversations.agent,
          conversations.room,
          conversations.threadRoot,
        ],
        set: { name: input.name },
      })
      .returning()
    return row!
  })

export type ThreadOrigin = (typeof threadOrigins)[number]

/**
 * 受信 1 件ごとにエージェントへ渡す、会話の事実。
 * 人数は受信の送り手から数える。エージェントの発言は受信に入らないので、含まれない。
 */
export const conversationFacts = (conversation: ConversationRow) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [counted] = yield* db
      .select({ humans: countDistinct(inboundMessages.sender) })
      .from(inboundMessages)
      .where(eq(inboundMessages.conversationId, conversation.id))
    // スレッドの利用許可は親の会話に従う
    const [owner] =
      conversation.parentId === null
        ? [conversation]
        : yield* db.select().from(conversations).where(eq(conversations.id, conversation.parentId))
    return { humans: counted!.humans, access: owner?.access ?? null }
  })

/** 親の会話の行は `threadRoot` が空文字で、配達先にはスレッドの根が無いものとして渡す */
export const optionalThreadRoot = (threadRoot: string) =>
  threadRoot === '' ? undefined : threadRoot

/** スレッドの会話は、根の発言ごとに 1 つで、親の会話の部屋と名前を引き継ぐ。作られたときから加わっている。 */
export const ensureThread = (
  parent: ConversationRow,
  threadRoot: string,
  createdBy: ThreadOrigin,
  /** 加わる前の発言。スレッドの行と同じトランザクションで、起こさない発言として残す */
  earlier: readonly Omit<NewInboundMessage, 'conversationId' | 'wakes'>[] = [],
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .insert(conversations)
          .values({
            channel: parent.channel,
            agent: parent.agent,
            room: parent.room,
            threadRoot,
            parentId: parent.id,
            kind: parent.kind,
            name: parent.name,
            joined: true,
            createdBy,
          })
          .onConflictDoUpdate({
            target: [
              conversations.channel,
              conversations.agent,
              conversations.room,
              conversations.threadRoot,
            ],
            set: { name: parent.name },
          })
          .returning()
        if (earlier.length > 0)
          yield* tx
            .insert(inboundMessages)
            .values(earlier.map((m) => ({ ...m, conversationId: row!.id, wakes: false })))
            .onConflictDoNothing()
        return row!
      }),
    )
  })

/** 利用許可を外すと、親の会話の行は残り、未許可に戻る */
export const setAccess = (key: ParentKey, level: Access | undefined) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    if (level === undefined) {
      yield* db
        .update(conversations)
        .set({ access: null })
        .where(and(parentOf(key), eq(conversations.kind, 'channel')))
      return
    }
    yield* db
      .insert(conversations)
      .values({ ...key, threadRoot: '', kind: 'channel', style: 'threads', access: level })
      .onConflictDoUpdate({
        target: [
          conversations.channel,
          conversations.agent,
          conversations.room,
          conversations.threadRoot,
        ],
        set: { access: level },
        // DM の利用許可はいつも利用者のみ
        setWhere: eq(conversations.kind, 'channel'),
      })
  })

/** 型は親の会話に持つ。変えても会話、Session、会話履歴は消えず、受信のたびに読まれるので次の受信から効く。DM の型はいつも流れで、変えない */
export const setStyle = (key: ParentKey, style: ConversationStyle) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .insert(conversations)
      .values({ ...key, threadRoot: '', kind: 'channel', style })
      .onConflictDoUpdate({
        target: [
          conversations.channel,
          conversations.agent,
          conversations.room,
          conversations.threadRoot,
        ],
        set: { style },
        setWhere: eq(conversations.kind, 'channel'),
      })
  })

export const listAccess = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .select({
      id: conversations.id,
      agent: conversations.agent,
      room: conversations.room,
      kind: conversations.kind,
      access: conversations.access,
    })
    .from(conversations)
    .where(and(eq(conversations.threadRoot, ''), isNotNull(conversations.access)))
    .orderBy(asc(conversations.agent), asc(conversations.channel), asc(conversations.room))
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
      .values({ ...message, afterReset: resetsOf(message.conversationId) })
      .onConflictDoNothing()
      .returning()
    return stored[0]
  })

export const saveInbound = (message: NewInboundMessage) =>
  Effect.map(storeInbound(message), (row) => row !== undefined)

/**
 * 走っているターンに割り当てられた受信の id を返す。ターンが走っていなければ、何も割り当てない。
 * 押し込む受信が割り当てられなければ、一緒に渡す残しただけの発言も割り当てない。
 */
export const assignInboundToRunningTurn = (
  pushedId: InboundMessageId,
  keptIds: readonly InboundMessageId[],
  turnId: TurnId,
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) => {
      const assign = (ids: readonly InboundMessageId[]) =>
        tx
          .update(inboundMessages)
          .set({ turnId })
          .where(
            and(
              inArray(inboundMessages.id, [...ids]),
              isNull(inboundMessages.turnId),
              isNull(inboundMessages.outcome),
              exists(
                tx
                  .select({ id: turns.id })
                  .from(turns)
                  .where(and(eq(turns.id, turnId), eq(turns.state, 'running'))),
              ),
            ),
          )
          .returning({ id: inboundMessages.id })
      return Effect.gen(function* () {
        const pushed = yield* assign([pushedId])
        if (pushed.length === 0) return []
        const kept = keptIds.length === 0 ? [] : yield* assign(keptIds)
        return [...kept, ...pushed].map((row) => row.id)
      })
    })
  })

/** 停止の対象。会話 1 つか、Agent のすべての会話 */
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

export const listPendingControlRequests = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .select()
    .from(controlRequests)
    .where(isNull(controlRequests.handledAt))
    .orderBy(asc(controlRequests.id))
})

export const markControlHandled = (id: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(controlRequests)
      .set({ handledAt: new Date() })
      .where(eq(controlRequests.id, id))
  })

export const getControlRequest = (id: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select().from(controlRequests).where(eq(controlRequests.id, id))
    return row
  })

export const interruptDisallowedInbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  const parent = alias(conversations, 'parent')
  const allowed = db
    .select({ id: conversations.id })
    .from(conversations)
    // スレッドの利用許可は親の会話に従う
    .innerJoin(parent, eq(parent.id, sql`coalesce(${conversations.parentId}, ${conversations.id})`))
    .where(
      and(
        eq(conversations.id, inboundMessages.conversationId),
        or(
          eq(parent.access, 'everyone'),
          and(eq(parent.access, 'user'), eq(inboundMessages.fromUser, true)),
        ),
      ),
    )
  yield* db
    .update(inboundMessages)
    .set({ outcome: 'interrupted' })
    .where(
      and(
        // 残しただけの発言は、許されない人のものだから残してある。
        eq(inboundMessages.wakes, true),
        isNull(inboundMessages.turnId),
        isNull(inboundMessages.outcome),
        notExists(allowed),
      ),
    )
})

export const createTurn = (input: {
  readonly sessionId: string
  readonly inboundIds: readonly InboundMessageId[]
}) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [turn] = yield* tx
          .insert(turns)
          .values({ sessionId: input.sessionId, state: 'queued' })
          .returning({ id: turns.id })
        const assigned =
          input.inboundIds.length === 0
            ? []
            : yield* tx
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

/** CLI が最初の出力を返した時点で、そのターンはエージェントが実行を始めたことになる */
export const markTurnExecuting = (turnId: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(turns)
      .set({ startedAt: new Date() })
      .where(and(eq(turns.id, turnId), isNull(turns.startedAt)))
  })

export const recordToolCall = (call: NewToolCall) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.insert(toolCalls).values({ ...call, startedAt: new Date() })
  })

export const listUnfinishedTurns = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(turns).where(inArray(turns.state, unfinishedTurnStates))
})

export type InboundRow = typeof inboundMessages.$inferSelect
export type SessionRow = typeof sessions.$inferSelect & { readonly conversation: ConversationRow }
export type DbError = Effect.Error<ReturnType<typeof closeTurn>>
export type StoreError = DbError | InboundNotAssignable

const joined = (row: { session: typeof sessions.$inferSelect; conversation: ConversationRow }) =>
  ({ ...row.session, conversation: row.conversation }) satisfies SessionRow

const withConversation = { session: sessions, conversation: conversations } as const

export const findSession = (conversationId: ConversationId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select(withConversation)
      .from(sessions)
      .innerJoin(conversations, eq(conversations.id, sessions.conversationId))
      .where(and(eq(sessions.conversationId, conversationId), ne(sessions.status, 'ended')))
      .orderBy(asc(sessions.status))
      .limit(1)
    return row && joined(row)
  })

export const getSession = (id: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select(withConversation)
      .from(sessions)
      .innerJoin(conversations, eq(conversations.id, sessions.conversationId))
      .where(eq(sessions.id, id))
    return row && joined(row)
  })

export const insertSession = (session: typeof sessions.$inferInsert) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .insert(sessions)
      .values({ ...session, afterReset: resetsOf(session.conversationId) })
      .onConflictDoNothing()
  })

/** やり直しを数え、今の Session を終わらせ、同じ会話の新しい Session を 1 つのトランザクションで作る */
export const replaceSession = (endedId: string, created: typeof sessions.$inferInsert) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.update(sessions).set({ status: 'ended' }).where(eq(sessions.id, endedId))
        yield* tx
          .update(conversations)
          .set({ resets: sql`${conversations.resets} + 1` })
          .where(eq(conversations.id, created.conversationId))
        yield* tx
          .insert(sessions)
          .values({ ...created, afterReset: resetsOf(created.conversationId) })
        // やり直しの間に届いて保留した受信は、新しい Session が答えるので、やり直しの後の世代にする。
        yield* tx
          .update(inboundMessages)
          .set({ afterReset: resetsOf(created.conversationId) })
          .where(unassigned(created.conversationId))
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
      .where(
        and(
          eq(turns.sessionId, sessionId),
          beforeTurnId === undefined ? undefined : lt(turns.id, beforeTurnId),
        ),
      )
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
export const findLastTurnEnd = (sessionId: string, beforeTurnId?: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({ endReason: turns.endReason })
      .from(turns)
      .where(
        and(
          eq(turns.sessionId, sessionId),
          beforeTurnId === undefined ? undefined : lt(turns.id, beforeTurnId),
        ),
      )
      .orderBy(desc(turns.id))
      .limit(1)
    return row?.endReason
  })

export const findLastCompletedTurn = (sessionId: string, beforeTurnId: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({
        promptUuid: turns.promptUuid,
        lastAssistantUuid: turns.lastAssistantUuid,
        endedAt: turns.endedAt,
      })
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

/** `session` の会話記録を、終わったターン `turn` の終わりで切る分岐点。会話記録の id か分岐点が無ければ undefined */
const forkPointOf = (
  session: { readonly id: string; readonly claudeSessionId: string | null },
  turn: { readonly lastAssistantUuid: string | null; readonly endedAt: Date | null } | undefined,
): ForkPoint | undefined =>
  session.claudeSessionId === null || !turn?.lastAssistantUuid || !turn.endedAt
    ? undefined
    : {
        parentSessionId: session.id,
        parentClaudeSessionId: session.claudeSessionId,
        atUuid: turn.lastAssistantUuid,
        until: turn.endedAt.getTime(),
      }

/**
 * DM の本流の発言を根とするスレッドの Session が、どこから分岐するかを決める。
 * 根を含むターンが終わっていればその終わりから、まだなら、それより前に終わった最後のターンから分岐し、根の本文を添える。
 * まだ動いている根のターンより前に終わったターンが無ければ、分岐せず根の本文だけを添える。
 * 根が履歴に無い・やり直しより前の Session のターンだ・終わった根のターンに分岐点が無いときは undefined で、ふつうの空の Session になる。
 */
export const findForkSpec = (thread: ConversationRow) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    if (thread.parentId === null || thread.kind !== 'dm') return undefined
    const [parent] = yield* db
      .select()
      .from(conversations)
      .where(eq(conversations.id, thread.parentId))
    const [received] = yield* db
      .select({ turnId: inboundMessages.turnId, body: inboundMessages.body })
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.conversationId, thread.parentId),
          eq(inboundMessages.platformMessageId, thread.threadRoot),
        ),
      )
    const [sent] = received
      ? []
      : yield* db
          .select({ turnId: outboundMessages.turnId, body: outboundMessages.body })
          .from(outboundPosts)
          .innerJoin(outboundMessages, eq(outboundMessages.id, outboundPosts.outboundId))
          .where(
            and(
              eq(outboundPosts.conversationId, thread.parentId),
              eq(outboundPosts.platformMessageId, thread.threadRoot),
            ),
          )
    const root = received ?? sent
    if (!parent || !root) return undefined
    const [rootTurn] =
      root.turnId === null ? [] : yield* db.select().from(turns).where(eq(turns.id, root.turnId))
    // まだ割り当てられていない根は、今の Session の、これまでに終わったターンから分岐する。
    const owner = rootTurn ? yield* getSession(rootTurn.sessionId) : yield* findSession(parent.id)
    if (!owner || owner.afterReset !== parent.resets) return undefined
    const done = rootTurn?.state === 'completed' ? rootTurn : undefined
    const point = forkPointOf(
      owner,
      done ??
        (yield* findLastCompletedTurn(owner.id, rootTurn?.id ?? TurnId(Number.MAX_SAFE_INTEGER))),
    )
    if (done) return point
    return { ...point, rootBody: root.body } satisfies ForkSpec
  })

export const listSessionsWithUnassignedInbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .selectDistinct({ id: sessions.id, conversationId: sessions.conversationId })
    .from(sessions)
    .innerJoin(inboundMessages, eq(inboundMessages.conversationId, sessions.conversationId))
    .where(
      and(
        eq(sessions.status, 'active'),
        eq(inboundMessages.wakes, true),
        isNull(inboundMessages.turnId),
        isNull(inboundMessages.outcome),
      ),
    )
})

const allowedConversation = (db: Effect.Success<typeof AgentRuntimeDb>) => {
  const parent = alias(conversations, 'parent')
  return exists(
    db
      .select({ one: sql`1` })
      .from(parent)
      .where(
        and(
          eq(parent.id, sql`coalesce(${conversations.parentId}, ${conversations.id})`),
          isNotNull(parent.access),
        ),
      ),
  )
}

/**
 * 分岐で作られ、最初のターンがまだ中身を実行していない Session。DB の状態だけで決まるので、障害の後も 2 度動かない。
 * CLI が最初の出力を返す前に止まったターンと、会話を見つけられずに終わったターンは、何も実行していないので数えない。
 */
const awaitingHandoff = (db: Effect.Success<typeof AgentRuntimeDb>) =>
  and(
    eq(sessions.status, 'active'),
    sql`json_extract(${sessions.fork}, '$.handoff') is not null`,
    notExists(
      db
        .select({ id: turns.id })
        .from(turns)
        .where(
          and(
            eq(turns.sessionId, sessions.id),
            isNotNull(turns.startedAt),
            sql`(${turns.endReason} is null or ${turns.endReason} <> 'resume_unreadable')`,
          ),
        ),
    ),
  )

/** 利用許可のある会話の、Handoff を待つ Session */
export const listSessionsAwaitingHandoff = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .select({ id: sessions.id, conversationId: sessions.conversationId })
    .from(sessions)
    .innerJoin(conversations, eq(conversations.id, sessions.conversationId))
    .where(and(awaitingHandoff(db), allowedConversation(db)))
})

export const isAwaitingHandoff = (sessionId: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), awaitingHandoff(db)))
    return rows.length > 0
  })

/** 停止の要求が届いた会話の Handoff を、まだ始まっていなくても消化したものにし、後で動かさない */
export const consumeHandoff = (target: StopTarget) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(sessions)
      .set({ fork: sql`json_remove(${sessions.fork}, '$.handoff')` })
      .where(
        and(awaitingHandoff(db), inArray(sessions.conversationId, conversationsOf(db, target))),
      )
  })

const unassigned = (conversationId: ConversationId) =>
  and(
    eq(inboundMessages.conversationId, conversationId),
    isNull(inboundMessages.turnId),
    isNull(inboundMessages.outcome),
  )

/** ターンを始める束。起こす受信が無ければ空で、残しただけの発言は、起こす受信と一緒にだけ入る */
export const listUnassignedInbound = (conversationId: ConversationId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select()
      .from(inboundMessages)
      .where(unassigned(conversationId))
      .orderBy(asc(inboundMessages.id))
    return rows.some((row) => row.wakes) ? rows : []
  })

/** 走っているターンに押し込む受信と一緒に渡す、それより前に残しただけの発言 */
export const listKeptInboundBefore = (conversationId: ConversationId, beforeId: InboundMessageId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db
      .select()
      .from(inboundMessages)
      .where(
        and(
          unassigned(conversationId),
          eq(inboundMessages.wakes, false),
          lt(inboundMessages.id, beforeId),
        ),
      )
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
  readonly from: readonly (typeof unfinishedTurnStates)[number][]
  readonly to: 'completed' | 'failed' | 'interrupted'
  readonly endReason: string | null
  readonly lastAssistantUuid: string | null
  readonly inboundOutcome: 'answered' | 'failed' | 'interrupted'
  readonly notice: { readonly idempotencyKey: string; readonly body: string } | null
  /** CLI が取り消した押し込みの受信。ターンの終わり方によらず interrupted にする */
  readonly cancelledInbound?: readonly InboundMessageId[]
  /** 見送ったやり取りの受信。そのやり取りは終わっているので、ターンの終わり方によらず skipped にする */
  readonly skippedInbound?: readonly InboundMessageId[]
  /** モデルが読む前に閉じる押し込みの受信。残しただけの発言は、割り当てを外して次に起こす受信と同じ束へ戻す */
  readonly releasedInbound?: readonly InboundMessageId[]
  /** このターンの受信を、結果を付けずに未割り当てへ戻す。ターンは何も実行していないので、次のターンが答える */
  readonly releaseAllInbound?: true
  /** 正常に終わるときだけ、そのターンを起こした発言の下に、この終わりから分岐するスレッドと Session を同じトランザクションで作る */
  readonly branch?: { readonly rootPlatformMessageId: string; readonly handoff: string }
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
        if (closing.skippedInbound?.length) {
          yield* tx
            .update(inboundMessages)
            .set({ outcome: 'skipped', answeredAt: null })
            .where(inArray(inboundMessages.id, [...closing.skippedInbound]))
        }
        if (closing.cancelledInbound?.length) {
          yield* tx
            .update(inboundMessages)
            .set({ outcome: 'interrupted', answeredAt: null })
            .where(inArray(inboundMessages.id, [...closing.cancelledInbound]))
        }
        // 答え終わらずに閉じたターンでは、モデルが読んだかどうかを問わず残しただけの発言を戻す。黙って失うより重複を選ぶ。
        if (closing.inboundOutcome !== 'answered') {
          yield* tx
            .update(inboundMessages)
            .set({ turnId: null, outcome: null, answeredAt: null })
            .where(
              and(
                eq(inboundMessages.turnId, closing.turnId),
                eq(inboundMessages.wakes, false),
                ne(inboundMessages.outcome, 'skipped'),
              ),
            )
        }
        // 起こす受信はここまでの結果のままにし、先の更新で outcome が付いた残しただけの発言だけを戻す。
        if (closing.releasedInbound?.length) {
          yield* tx
            .update(inboundMessages)
            .set({ turnId: null, outcome: null, answeredAt: null })
            .where(
              and(
                inArray(inboundMessages.id, [...closing.releasedInbound]),
                eq(inboundMessages.wakes, false),
              ),
            )
        }
        if (closing.releaseAllInbound) {
          yield* tx
            .update(inboundMessages)
            .set({ turnId: null, outcome: null, answeredAt: null })
            .where(eq(inboundMessages.turnId, closing.turnId))
        }
        if (closing.branch && closing.to === 'completed' && closing.lastAssistantUuid) {
          const [parentSession] = yield* tx
            .select()
            .from(sessions)
            .where(eq(sessions.id, closing.sessionId))
          const [parent] = parentSession
            ? yield* tx
                .select()
                .from(conversations)
                .where(eq(conversations.id, parentSession.conversationId))
            : []
          // スレッドの中ではさらにスレッドを作れない。
          if (parentSession?.claudeSessionId && parent && parent.parentId === null) {
            const [thread] = yield* tx
              .insert(conversations)
              .values({
                channel: parent.channel,
                agent: parent.agent,
                room: parent.room,
                threadRoot: closing.branch.rootPlatformMessageId,
                parentId: parent.id,
                kind: parent.kind,
                name: parent.name,
                joined: true,
                createdBy: 'agent',
              })
              .onConflictDoUpdate({
                target: [
                  conversations.channel,
                  conversations.agent,
                  conversations.room,
                  conversations.threadRoot,
                ],
                set: { name: parent.name },
              })
              .returning()
            // 利用者が先にスレッドで返信して Session ができていれば、その Session を続ける。
            yield* tx
              .insert(sessions)
              .values({
                id: crypto.randomUUID(),
                conversationId: thread!.id,
                claudeSessionId: crypto.randomUUID(),
                status: 'active',
                afterReset: resetsOf(thread!.id),
                fork: {
                  parentSessionId: parentSession.id,
                  parentClaudeSessionId: parentSession.claudeSessionId,
                  atUuid: closing.lastAssistantUuid,
                  until: now.getTime(),
                  handoff: closing.branch.handoff,
                },
              })
              .onConflictDoNothing()
          }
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
        conversationId: conversations.id,
        channel: conversations.channel,
        room: conversations.room,
        threadRoot: conversations.threadRoot,
        agent: conversations.agent,
        sessionId: outboundMessages.sessionId,
        turnId: outboundMessages.turnId,
        kind: outboundMessages.kind,
        body: outboundMessages.body,
      })
      .from(outboundMessages)
      .innerJoin(sessions, eq(sessions.id, outboundMessages.sessionId))
      .innerJoin(conversations, eq(conversations.id, sessions.conversationId))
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
    return claimed.length === 1
      ? { ...next, threadRoot: optionalThreadRoot(next.threadRoot) }
      : undefined
  })

export const releaseAllSendingOutbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  yield* db
    .update(outboundMessages)
    .set({ state: 'pending' })
    .where(eq(outboundMessages.state, 'sending'))
})

const moveOutbound = (id: number, from: 'sending', to: 'pending' | 'failed') =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(outboundMessages)
      .set({ state: to })
      .where(and(eq(outboundMessages.id, id), eq(outboundMessages.state, from)))
  })

/** 投稿は既に出ているので、行が `sending` でなくなっていても ts は残す */
export const markDelivered = (
  message: { readonly id: number; readonly conversationId: ConversationId },
  posts: readonly string[],
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx
          .update(outboundMessages)
          .set({ state: 'delivered' })
          .where(and(eq(outboundMessages.id, message.id), eq(outboundMessages.state, 'sending')))
        if (posts.length > 0)
          yield* tx
            .insert(outboundPosts)
            .values(
              posts.map((platformMessageId) => ({
                outboundId: message.id,
                conversationId: message.conversationId,
                platformMessageId,
              })),
            )
            .onConflictDoNothing()
      }),
    )
  })

export const releaseOutbound = (id: number) => moveOutbound(id, 'sending', 'pending')

export const markUndeliverable = (id: number) => moveOutbound(id, 'sending', 'failed')

export type HistoryEntry = {
  readonly from: 'user' | 'agent'
  readonly name: string | null
  /** 受信の送り手の id と、利用者本人かどうか。エージェントの返事では null */
  readonly sender: { readonly id: string; readonly isUser: boolean } | null
  readonly text: string
  readonly at: Date
}

/** 組み直しに使う、`session` と同じやり直しの世代の発言。今のターンの受信は入れず、古い順に直近の `limit` 件を返す */
export const listHistory = (
  session: SessionRow,
  currentTurnId: TurnId | undefined,
  limit: number,
  /** この時刻より後の発言は入れない（ms） */
  until?: number,
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const { conversationId, afterReset: resets } = session
    const received = yield* db
      .select()
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.conversationId, conversationId),
          eq(inboundMessages.afterReset, resets),
          isNotNull(inboundMessages.turnId),
          currentTurnId === undefined ? undefined : ne(inboundMessages.turnId, currentTurnId),
          until === undefined ? undefined : lte(inboundMessages.receivedAt, new Date(until)),
        ),
      )
    const sent = yield* db
      .select({ body: outboundMessages.body, at: outboundMessages.createdAt })
      .from(outboundMessages)
      .innerJoin(sessions, eq(sessions.id, outboundMessages.sessionId))
      .where(
        and(
          eq(sessions.conversationId, conversationId),
          eq(sessions.afterReset, resets),
          ne(outboundMessages.kind, 'notice'),
          eq(outboundMessages.state, 'delivered'),
          until === undefined ? undefined : lte(outboundMessages.createdAt, new Date(until)),
        ),
      )
    const entries: HistoryEntry[] = [
      ...received.map((r) => ({
        from: 'user' as const,
        name: r.senderName,
        sender: { id: r.sender, isUser: r.fromUser },
        text: r.body,
        at: r.receivedAt,
      })),
      ...sent.map((o) => ({
        from: 'agent' as const,
        name: null,
        sender: null,
        text: o.body,
        at: o.at,
      })),
    ]
    return entries.toSorted((a, b) => a.at.getTime() - b.at.getTime()).slice(-limit)
  })

export type ControlRequest = typeof controlRequests.$inferSelect

/** 整理のターンの行を作る。受信を持たない */
export const createMaintenanceTurn = (sessionId: string, reason: MaintenanceReason) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [turn] = yield* db
      .insert(turns)
      .values({ sessionId, state: 'queued', maintenance: reason })
      .returning({ id: turns.id })
    return turn!.id
  })

export const markCompacted = (conversationId: ConversationId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(conversations)
      .set({ compactedAt: new Date() })
      .where(eq(conversations.id, conversationId))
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
  Effect.gen(function* () {
    if (session.claudeSessionId === null) return undefined
    const point = yield* findLastCompletedTurn(session.id, TurnId(Number.MAX_SAFE_INTEGER))
    if (!point?.lastAssistantUuid || !point.endedAt) return undefined
    return {
      parentSessionId: session.id,
      parentClaudeSessionId: session.claudeSessionId,
      atUuid: point.lastAssistantUuid,
      until: point.endedAt.getTime(),
    } satisfies ForkSpec
  })

/** Agent の統合の記録。重なって次の夜にやり直す分は、Digest の読み始めに数えない */
export const insertConsolidation = (row: typeof memoryConsolidations.$inferInsert) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.insert(memoryConsolidations).values(row)
  })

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
    // 会話ごとの最新の版だけを残し、古い更新から渡す。
    const latest = new Map<ConversationId, (typeof rows)[number]>()
    for (const row of rows) latest.set(row.conversationId, row)
    const pending = [...latest.values()]
      .filter((row) => row.version > (row.delivered ?? 0))
      .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    return {
      entries: pending.slice(0, limit),
      rest: Math.max(0, pending.length - limit),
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
