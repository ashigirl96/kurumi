import { dirname } from 'node:path'

import {
  type SQL,
  and,
  asc,
  count,
  countDistinct,
  defineRelations,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { type AnySQLiteColumn, alias } from 'drizzle-orm/sqlite-core'
import { Context, Data, Effect, Layer } from 'effect'

import type { AttachmentRef, OutboundAttachment } from './attachments.ts'
import {
  type ConversationPlace,
  type ThreadPlace,
  placeOf,
  postTarget,
  parentColumn,
  threadRootColumn,
  unrootedColumnPattern,
} from './conversation-place.ts'
import * as schema from './schema.ts'
import {
  type ConversationId,
  type ConversationStyle,
  type BranchSpec,
  type ClosingDecision,
  type InboundMessageId,
  type MaintenanceReason,
  type TurnId,
  type TurnState,
  accessLevels,
  conversations,
  gatewayRequests,
  inboundMessages,
  outboundMessages,
  outboundPosts,
  scheduleCards,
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

class InboundNotAssignable extends Data.TaggedError('InboundNotAssignable')<{
  readonly requested: number
  readonly assigned: number
}> {}

const turnTransitions = {
  queued: ['running', 'interrupted'],
  running: ['closing', 'failed', 'interrupted'],
  closing: ['completed', 'interrupted'],
  completed: [],
  failed: [],
  interrupted: [],
} as const satisfies Record<TurnState, readonly TurnState[]>

export const resetsOf = (conversationId: ConversationId | number) =>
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
  | 'attachments'
>

type ConversationRecord = typeof conversations.$inferSelect

/** `thread_root` の列は `place` に直してここから出す。列の値は `toConversation` と `postTargetOf` が読み、`threadRootColumn` と `parentColumn` が書く */
export type ConversationRow = Omit<ConversationRecord, 'threadRoot'> & {
  readonly place: ConversationPlace
}

export const toConversation = ({ threadRoot, ...rest }: ConversationRecord): ConversationRow => ({
  ...rest,
  place: placeOf(threadRoot),
})

/** 同じ部屋でも Agent が違えば別の会話で、受信は受け取った Agent にだけ渡る */
export type ParentKey = {
  readonly channel: string
  readonly agent: string
  readonly room: string
}

export type Access = (typeof accessLevels)[number]

export const isAllowed = (access: Access | null | undefined, fromUser: boolean) =>
  access === 'everyone' || (access === 'user' && fromUser)

export const allowedUnder = (parentAccess: AnySQLiteColumn) =>
  or(
    eq(parentAccess, 'everyone'),
    and(eq(parentAccess, 'user'), eq(inboundMessages.fromUser, true)),
  )

const conversationOf = (key: ParentKey, place: ConversationPlace) =>
  and(
    eq(conversations.channel, key.channel),
    eq(conversations.agent, key.agent),
    eq(conversations.room, key.room),
    eq(conversations.threadRoot, threadRootColumn(place)),
  )

const parentOf = (key: ParentKey) => conversationOf(key, { kind: 'parent' })

export const findParent = (key: ParentKey) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select().from(conversations).where(parentOf(key))
    return row && toConversation(row)
  })

export const findThread = (key: ParentKey, place: ConversationPlace) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select().from(conversations).where(conversationOf(key, place))
    return row && toConversation(row)
  })

export const defaultStyle = 'threads'

/** 部屋の名前は、Host が動く間は覚えた値が、再起動の後は引き直した値が渡るので、既にある行でも更新する */
export const ensureParent = (input: ParentKey & Pick<ConversationRow, 'kind' | 'name'>) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const dm = input.kind === 'dm'
    const [row] = yield* db
      .insert(conversations)
      .values({
        ...input,
        threadRoot: parentColumn,
        style: defaultStyle,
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
    return toConversation(row!)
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

export type Transaction = Parameters<
  Parameters<Effect.Success<typeof AgentRuntimeDb>['transaction']>[0]
>[0]

/** スレッドの会話は、根の発言ごとに 1 つで、親の会話の部屋と名前を引き継ぐ。作られたときから加わっている。 */
export const upsertThread = (
  tx: Transaction,
  parent: ConversationRow,
  place: ThreadPlace,
  createdBy: ThreadOrigin,
) =>
  tx
    .insert(conversations)
    .values({
      channel: parent.channel,
      agent: parent.agent,
      room: parent.room,
      threadRoot: threadRootColumn(place),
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
    .pipe(Effect.map(([row]) => toConversation(row!)))

export const ensureThread = (
  parent: ConversationRow,
  place: ThreadPlace,
  createdBy: ThreadOrigin,
  /** 加わる前の発言。スレッドの行と同じトランザクションで、起こさない発言として残す */
  earlier: readonly Omit<NewInboundMessage, 'conversationId' | 'wakes'>[] = [],
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const row = yield* upsertThread(tx, parent, place, createdBy)
        if (earlier.length > 0)
          yield* tx
            .insert(inboundMessages)
            .values(earlier.map((m) => ({ ...m, conversationId: row.id, wakes: false })))
            .onConflictDoNothing()
        return row
      }),
    )
  })

/** 利用許可を外すと、親の会話の行は残り、未許可に戻る */
export const writeAccess = (
  db: Pick<Transaction, 'insert' | 'update'>,
  { channel, agent, room }: ParentKey,
  level: Access | undefined,
) =>
  Effect.gen(function* () {
    const key = { channel, agent, room }
    if (level === undefined) {
      yield* db
        .update(conversations)
        .set({ access: null })
        .where(and(parentOf(key), eq(conversations.kind, 'channel')))
      return
    }
    yield* db
      .insert(conversations)
      .values({
        ...key,
        threadRoot: parentColumn,
        kind: 'channel',
        style: 'threads',
        access: level,
      })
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

export const setAccess = (key: ParentKey, level: Access | undefined) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* writeAccess(db, key, level)
  })

/** 型は親の会話に持つ。変えても会話、Session、会話履歴は消えず、受信のたびに読まれるので次の受信から効く */
export const setStyle = (
  key: ParentKey,
  style: ConversationStyle,
  kind: ConversationRow['kind'] = 'channel',
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .insert(conversations)
      .values({
        ...key,
        threadRoot: parentColumn,
        kind,
        style,
        access: kind === 'dm' ? 'user' : null,
      })
      .onConflictDoUpdate({
        target: [
          conversations.channel,
          conversations.agent,
          conversations.room,
          conversations.threadRoot,
        ],
        set: { style },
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
    .where(and(eq(conversations.threadRoot, parentColumn), isNotNull(conversations.access)))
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

export const interruptInbound = (id: InboundMessageId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(inboundMessages)
      .set({ outcome: 'interrupted' })
      .where(
        and(
          eq(inboundMessages.id, id),
          isNull(inboundMessages.turnId),
          isNull(inboundMessages.outcome),
        ),
      )
  })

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
      const assign = (ids: readonly InboundMessageId[], ...guards: SQL[]) =>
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
              ...guards,
            ),
          )
          .returning({ id: inboundMessages.id })
      return Effect.gen(function* () {
        // 受信を読んだ後に下げた利用許可が許さない人の受信は、走っているターンに入れない。
        const pushed = yield* assign([pushedId], exists(allowedSender(db)))
        if (pushed.length === 0) return []
        const kept = keptIds.length === 0 ? [] : yield* assign(keptIds)
        return [...kept, ...pushed].map((row) => row.id)
      })
    })
  })

const allowedSender = (db: Effect.Success<typeof AgentRuntimeDb>) => {
  const parent = alias(conversations, 'parent')
  return (
    db
      .select({ id: conversations.id })
      .from(conversations)
      // スレッドの利用許可は親の会話に従う
      .innerJoin(
        parent,
        eq(parent.id, sql`coalesce(${conversations.parentId}, ${conversations.id})`),
      )
      .where(and(eq(conversations.id, inboundMessages.conversationId), allowedUnder(parent.access)))
  )
}

export const interruptDisallowedInbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  yield* db
    .update(inboundMessages)
    .set({ outcome: 'interrupted' })
    .where(
      and(
        // 残しただけの発言は、許されない人のものだから残してある。
        eq(inboundMessages.wakes, true),
        isNull(inboundMessages.turnId),
        isNull(inboundMessages.outcome),
        notExists(allowedSender(db)),
      ),
    )
})

export const createMaintenanceTurn = (sessionId: string, reason: MaintenanceReason) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [turn] = yield* db
      .insert(turns)
      .values({ sessionId, state: 'queued', maintenance: reason })
      .returning({ id: turns.id })
    return turn!.id
  })

export const createTurn = (input: {
  readonly sessionId: string
  readonly inboundIds: readonly InboundMessageId[]
  readonly indicatorAnchor?: string
}) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        if (input.inboundIds.length > 0) {
          const bundle = yield* tx
            .select({
              conversationId: inboundMessages.conversationId,
              occurrenceId: inboundMessages.occurrenceId,
            })
            .from(inboundMessages)
            .where(inArray(inboundMessages.id, [...input.inboundIds]))
          const occurrence = bundle.find((row) => row.occurrenceId !== null)
          // 予定の回は 1 つだけで始め、許された生の起こす受信が待っているなら譲る。
          if (occurrence !== undefined) {
            const [liveWaiting] = yield* tx
              .select({ id: inboundMessages.id })
              .from(inboundMessages)
              .where(
                and(
                  eq(inboundMessages.conversationId, occurrence.conversationId),
                  isNull(inboundMessages.occurrenceId),
                  eq(inboundMessages.wakes, true),
                  isNull(inboundMessages.turnId),
                  isNull(inboundMessages.outcome),
                  exists(allowedSender(db)),
                ),
              )
              .limit(1)
            if (bundle.length > 1 || liveWaiting !== undefined)
              return yield* new InboundNotAssignable({
                requested: input.inboundIds.length,
                assigned: 0,
              })
          }
        }
        const [turn] = yield* tx
          .insert(turns)
          .values({
            sessionId: input.sessionId,
            state: 'queued',
            indicatorAnchor: input.indicatorAnchor ?? null,
          })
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
                    // 受信を読んだ後に下げた利用許可が許さない人の起こす受信では、ターンを始めない。
                    or(eq(inboundMessages.wakes, false), exists(allowedSender(db))),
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
  fields: Partial<
    Pick<
      typeof turns.$inferInsert,
      'startedAt' | 'promptUuid' | 'lastAssistantUuid' | 'closingDecision'
    >
  > = {},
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

export type NewGatewayRequest = Omit<
  typeof gatewayRequests.$inferInsert,
  | 'id'
  | 'outcome'
  | 'refusal'
  | 'status'
  | 'bodyBytes'
  | 'bodySha256'
  | 'approval'
  | 'answeredBy'
  | 'answeredAt'
  | 'sendStartedAt'
  | 'startedAt'
  | 'endedAt'
>

export type GatewayRequestResult = Pick<
  typeof gatewayRequests.$inferInsert,
  | 'outcome'
  | 'refusal'
  | 'status'
  | 'bodyBytes'
  | 'bodySha256'
  | 'approval'
  | 'answeredBy'
  | 'answeredAt'
>

/** 送る前に 1 行書く（結果は null）。書けなければ、呼び出し側は送らない */
export const openRequest = (entry: NewGatewayRequest) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .insert(gatewayRequests)
      .values({ ...entry, startedAt: new Date() })
      .returning({ id: gatewayRequests.id })
    return row!.id
  })

export const closeRequest = (id: number, result: GatewayRequestResult) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(gatewayRequests)
      .set({ ...result, endedAt: new Date() })
      .where(eq(gatewayRequests.id, id))
  })

/** 承認した要求を、送る直前に 1 回の UPDATE で記録する */
export const markSending = (id: number, approved: { by: string; at: Date }) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(gatewayRequests)
      .set({
        approval: 'approved',
        answeredBy: approved.by,
        answeredAt: approved.at,
        sendStartedAt: new Date(),
      })
      .where(eq(gatewayRequests.id, id))
  })

export const listUnfinishedTurns = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  const rows = yield* db
    .select({
      turn: turns,
      channel: conversations.channel,
      agent: conversations.agent,
      room: conversations.room,
    })
    .from(turns)
    .leftJoin(sessions, eq(sessions.id, turns.sessionId))
    .leftJoin(conversations, eq(conversations.id, sessions.conversationId))
    .where(inArray(turns.state, unfinishedTurnStates))
  return rows.map(({ turn, channel, agent, room }) => ({
    ...turn,
    indicator:
      turn.indicatorAnchor === null || channel === null || agent === null || room === null
        ? undefined
        : { channel, agent, room, anchor: turn.indicatorAnchor },
  }))
})

const unfinishedIndicated = and(
  inArray(turns.state, unfinishedTurnStates),
  isNotNull(turns.indicatorAnchor),
)

export const findIndicatedTurn = (target: {
  readonly channel: string
  readonly agent: string
  readonly room: string
  readonly anchor: string
}) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({ conversationId: conversations.id, parentId: conversations.parentId })
      .from(turns)
      .innerJoin(sessions, eq(sessions.id, turns.sessionId))
      .innerJoin(conversations, eq(conversations.id, sessions.conversationId))
      .where(
        and(
          unfinishedIndicated,
          eq(turns.indicatorAnchor, target.anchor),
          eq(conversations.channel, target.channel),
          eq(conversations.agent, target.agent),
          eq(conversations.room, target.room),
        ),
      )
      .orderBy(desc(turns.id))
      .limit(1)
    if (!row) return undefined
    const [parent] = yield* db
      .select({ access: conversations.access })
      .from(conversations)
      .where(eq(conversations.id, row.parentId ?? row.conversationId))
    return { conversationId: row.conversationId, access: parent?.access ?? undefined }
  })

export type InboundRow = typeof inboundMessages.$inferSelect
export type SessionRow = typeof sessions.$inferSelect & { readonly conversation: ConversationRow }
export type DbError = Effect.Error<ReturnType<typeof closeTurn>>
export type StoreError = DbError | InboundNotAssignable

const joined = (row: { session: typeof sessions.$inferSelect; conversation: ConversationRecord }) =>
  ({ ...row.session, conversation: toConversation(row.conversation) }) satisfies SessionRow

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
          inArray(outboundMessages.kind, ['final', 'progress']),
        ),
      )
    return { toolCalls: calls!.count, delivered: sent!.count } satisfies PreviousInterruption
  })

/** `beforeTurnId` より前の最新のターンの end_reason */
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

/** `beforeTurnId` の前で completed になった最新のターン。中断されたターンは、CLI が入力を読む前に止まったことがあり、会話記録に残っているとは限らない。 */
export const findLastCompletedTurn = (sessionId: string, beforeTurnId?: TurnId) =>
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
          beforeTurnId === undefined ? undefined : lt(turns.id, beforeTurnId),
          eq(turns.state, 'completed'),
        ),
      )
      .orderBy(desc(turns.id))
      .limit(1)
    return row
  })

/** スレッドの Session が親の会話の History のどこまでを引き継ぐか。根が見つからなければ undefined */
export const findBranchSpec = (
  thread: ConversationRow,
  /** Session を作るきっかけの受信。threads 型の本流のメンションでは、これが根になる */
  opening?: NewInboundMessage,
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    if (thread.parentId === null) return undefined
    const [parent] = yield* db
      .select()
      .from(conversations)
      .where(eq(conversations.id, thread.parentId))
    if (!parent) return undefined
    const rootId = postTarget(thread.place)
    // 根が Reset より前の発言でも、今の世代を読むので、Reset より前の発言は引き継がない。
    const from = { parentId: parent.id, parentResets: parent.resets }
    if (parent.style === 'threads') {
      if (rootId === undefined || opening?.platformMessageId !== rootId) return undefined
      // 根のメンションはスレッドの受信で親の会話に無いので、根と同じ時刻の本流の発言も分岐の前として読む。
      return { ...from, until: opening.receivedAt.getTime() } satisfies BranchSpec
    }
    const root = yield* findThreadRoot(thread)
    if (!root) return undefined
    // 根は親の会話にあるので、根の直前で切り、根は最初の入力に別に添える。
    return { ...from, until: root.at.getTime() - 1 } satisfies BranchSpec
  })

/** スレッドの根のメッセージが親の会話にあれば、その発言。threads 型の根のメンションはスレッドの受信なので、親の会話に無い */
export const findThreadRoot = (thread: Pick<ConversationRow, 'parentId' | 'place'>) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const root = postTarget(thread.place)
    if (thread.parentId === null || root === undefined) return undefined
    const [received] = yield* db
      .select()
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.conversationId, thread.parentId),
          eq(inboundMessages.platformMessageId, root),
        ),
      )
    if (received) return receivedEntry(received)
    const [sent] = yield* db
      .select({
        at: outboundMessages.createdAt,
        body: outboundMessages.body,
        attachments: outboundMessages.attachments,
      })
      .from(outboundPosts)
      .innerJoin(outboundMessages, eq(outboundMessages.id, outboundPosts.outboundId))
      .where(
        and(
          eq(outboundPosts.conversationId, thread.parentId),
          eq(outboundPosts.platformMessageId, root),
        ),
      )
    return sent && sentEntry(sent)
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
export const awaitingHandoff = (db: Effect.Success<typeof AgentRuntimeDb>) =>
  and(
    eq(sessions.status, 'active'),
    sql`json_extract(${sessions.branch}, '$.handoff') is not null`,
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

const unassigned = (conversationId: ConversationId) =>
  and(
    eq(inboundMessages.conversationId, conversationId),
    isNull(inboundMessages.turnId),
    isNull(inboundMessages.outcome),
  )

/** `access` で始めるターンの束。起こす受信が無ければ空で、残しただけの発言は、起こす受信と一緒にだけ入る。`access` が許さない人の起こす受信は入れない */
export const listUnassignedInbound = (conversationId: ConversationId, access: Access | undefined) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select()
      .from(inboundMessages)
      .where(unassigned(conversationId))
      .orderBy(asc(inboundMessages.id))
    const taken = rows.filter((row) => !row.wakes || isAllowed(access, row.fromUser))
    const live = taken.filter((row) => row.occurrenceId === null)
    // 生の受信を先に答え、予定の回は生の受信が無いときに 1 つだけ別のターンで答える。
    if (live.some((row) => row.wakes)) return live
    const occurrence = taken.find((row) => row.occurrenceId !== null)
    return occurrence ? [occurrence] : []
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

const attachCards = (tx: Transaction, turnId: TurnId, outboundId: number) =>
  tx
    .update(scheduleCards)
    .set({ outboundId })
    .where(and(eq(scheduleCards.turnId, turnId), isNull(scheduleCards.outboundId)))

const flushCards = (tx: Transaction, turnId: TurnId, sessionId: string) =>
  Effect.gen(function* () {
    const left = yield* tx
      .select({ id: scheduleCards.id })
      .from(scheduleCards)
      .where(and(eq(scheduleCards.turnId, turnId), isNull(scheduleCards.outboundId)))
      .limit(1)
    if (left.length === 0) return
    const [row] = yield* tx
      .insert(outboundMessages)
      .values({
        sessionId,
        turnId,
        kind: 'schedule',
        body: '',
        idempotencyKey: `schedule-cards:${turnId}`,
        state: 'pending',
      })
      .onConflictDoNothing()
      .returning({ id: outboundMessages.id })
    if (row) yield* attachCards(tx, turnId, row.id)
  })

export type NewOutbound = Pick<
  typeof outboundMessages.$inferInsert,
  'sessionId' | 'turnId' | 'kind' | 'body' | 'idempotencyKey' | 'attachments'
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

/** ターンの返事は、そのターンが予定に触れて、まだどの投稿にも付いていないカードを、最後の部分に添えて 1 つの投稿にする */
export const insertFinalWithCards = (
  message: Omit<NewOutbound, 'kind' | 'turnId'> & { readonly turnId: TurnId },
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [stored] = yield* tx
          .insert(outboundMessages)
          .values({ ...message, kind: 'final', state: 'pending' })
          .onConflictDoNothing()
          .returning({ id: outboundMessages.id })
        if (stored) yield* attachCards(tx, message.turnId, stored.id)
        return stored !== undefined
      }),
    )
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

export type TurnEnd =
  | { readonly _tag: 'Completed' }
  | { readonly _tag: 'Failed'; readonly terminalReason: string | null }
  | {
      readonly _tag: 'Interrupted'
      readonly reason:
        | 'stopped'
        | 'timeout'
        | 'sandbox_exit'
        | 'host_stopped'
        | 'host_error'
        | 'resume_unreadable'
    }

export type Held = { readonly lastAssistantUuid: string | null; readonly decision: ClosingDecision }

const nothingHeld: Held = { lastAssistantUuid: null, decision: {} }

/** closing の行は答えを書き終えているので completed で閉じ、Host が止まった整理のターンだけは Memory を合わせないので interrupted で閉じる */
export const resolveClose = (
  row: { readonly state: TurnState; readonly maintenance: boolean },
  end: TurnEnd,
): TurnEnd | undefined => {
  const unexpected = { _tag: 'Interrupted', reason: 'host_error' } as const
  switch (row.state) {
    case 'queued':
      return end._tag === 'Interrupted' ? end : unexpected
    case 'running':
      return end._tag === 'Completed' ? unexpected : end
    case 'closing':
      return row.maintenance && end._tag === 'Interrupted' && end.reason === 'host_stopped'
        ? end
        : { _tag: 'Completed' }
    default:
      return undefined
  }
}

const closedStates = {
  Completed: { state: 'completed', inboundOutcome: 'answered' },
  Failed: { state: 'failed', inboundOutcome: 'failed' },
  Interrupted: { state: 'interrupted', inboundOutcome: 'interrupted' },
} as const

const noticeOf = (turnId: TurnId, end: TurnEnd) => {
  if (end._tag === 'Failed')
    return { idempotencyKey: `notice:failed:${turnId}`, body: 'モデルを呼べませんでした。' }
  if (end._tag === 'Interrupted' && end.reason !== 'resume_unreadable')
    return { idempotencyKey: `notice:interrupted:${turnId}`, body: '作業を中断しました。' }
  return null
}

/** closing の行は進んだときに書いた決定で閉じるので、`held` は closing に進む前に閉じるときにだけ使う */
export const closeTurn = (turnId: TurnId, end: TurnEnd, held: Held = nothingHeld) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* tx
          .select({
            state: turns.state,
            maintenance: turns.maintenance,
            sessionId: turns.sessionId,
            closingDecision: turns.closingDecision,
          })
          .from(turns)
          .where(eq(turns.id, turnId))
        const settled =
          row && resolveClose({ state: row.state, maintenance: row.maintenance !== null }, end)
        if (!row || !settled) return 'already-closed' as const
        const { state, inboundOutcome } = closedStates[settled._tag]
        const wasClosing = row.state === 'closing'
        const now = new Date()
        const moved = yield* tx
          .update(turns)
          .set({
            state,
            endedAt: now,
            endReason:
              settled._tag === 'Completed'
                ? null
                : settled._tag === 'Failed'
                  ? settled.terminalReason
                  : settled.reason,
            ...(wasClosing ? {} : { lastAssistantUuid: held.lastAssistantUuid }),
          })
          .where(and(eq(turns.id, turnId), eq(turns.state, row.state)))
          .returning({ id: turns.id })
        if (moved.length === 0) return 'already-closed' as const
        const decided = wasClosing ? (row.closingDecision ?? {}) : held.decision
        yield* tx
          .update(inboundMessages)
          .set({
            outcome: inboundOutcome,
            answeredAt: inboundOutcome === 'answered' ? now : null,
          })
          .where(eq(inboundMessages.turnId, turnId))
        if (decided.skippedInbound?.length) {
          yield* tx
            .update(inboundMessages)
            .set({ outcome: 'skipped', answeredAt: null })
            .where(inArray(inboundMessages.id, [...decided.skippedInbound]))
        }
        if (decided.cancelledInbound?.length) {
          yield* tx
            .update(inboundMessages)
            .set({ outcome: 'interrupted', answeredAt: null })
            .where(inArray(inboundMessages.id, [...decided.cancelledInbound]))
        }
        // 答え終わらずに閉じたターンでは、モデルが読んだかどうかを問わず残しただけの発言を戻す。黙って失うより重複を選ぶ。
        if (inboundOutcome !== 'answered') {
          yield* tx
            .update(inboundMessages)
            .set({ turnId: null, outcome: null, answeredAt: null })
            .where(
              and(
                eq(inboundMessages.turnId, turnId),
                eq(inboundMessages.wakes, false),
                ne(inboundMessages.outcome, 'skipped'),
              ),
            )
        }
        // 起こす受信はここまでの結果のままにし、先の更新で outcome が付いた残しただけの発言だけを戻す。
        if (decided.releasedInbound?.length) {
          yield* tx
            .update(inboundMessages)
            .set({ turnId: null, outcome: null, answeredAt: null })
            .where(
              and(
                inArray(inboundMessages.id, [...decided.releasedInbound]),
                eq(inboundMessages.wakes, false),
              ),
            )
        }
        // 会話を見つけられなかったターンは何も実行していないので、受信を結果を付けずに戻し、次のターンが答える。
        if (settled._tag === 'Interrupted' && settled.reason === 'resume_unreadable') {
          yield* tx
            .update(inboundMessages)
            .set({ turnId: null, outcome: null, answeredAt: null })
            .where(eq(inboundMessages.turnId, turnId))
        }
        if (decided.branch && state === 'completed') {
          const [parentSession] = yield* tx
            .select()
            .from(sessions)
            .where(eq(sessions.id, row.sessionId))
          const [parent] = parentSession
            ? yield* tx
                .select()
                .from(conversations)
                .where(eq(conversations.id, parentSession.conversationId))
            : []
          // スレッドの中ではさらにスレッドを作れない。
          if (parentSession && parent && parent.parentId === null) {
            const thread = yield* upsertThread(
              tx,
              toConversation(parent),
              { kind: 'thread', root: decided.branch.rootPlatformMessageId },
              'agent',
            )
            // 利用者が先にスレッドで返信して Session ができていれば、その Session を続ける。
            yield* tx
              .insert(sessions)
              .values({
                id: crypto.randomUUID(),
                conversationId: thread.id,
                status: 'active',
                afterReset: resetsOf(thread.id),
                branch: {
                  parentId: parent.id,
                  parentResets: parentSession.afterReset,
                  until: now.getTime(),
                  handoff: decided.branch.handoff,
                } satisfies BranchSpec,
              })
              .onConflictDoNothing()
          }
        }
        yield* flushCards(tx, turnId, row.sessionId)
        const notice = row.maintenance === null ? noticeOf(turnId, settled) : null
        if (notice) {
          yield* tx
            .insert(outboundMessages)
            .values({
              sessionId: row.sessionId,
              turnId: turnId,
              kind: 'notice',
              body: notice.body,
              idempotencyKey: notice.idempotencyKey,
              state: 'pending',
            })
            .onConflictDoNothing()
        }
        return 'closed' as const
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
        scheduleId: outboundMessages.scheduleId,
        attachments: outboundMessages.attachments,
        deliveredFiles: outboundMessages.deliveredFiles,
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
    if (claimed.length !== 1) return undefined
    const place = placeOf(next.threadRoot)
    return { ...next, threadRoot: postTarget(place), startsThread: place.kind === 'unrooted' }
  })

export const hasUnsentOutbound = (agent: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({ id: outboundMessages.id })
      .from(outboundMessages)
      .innerJoin(sessions, eq(sessions.id, outboundMessages.sessionId))
      .innerJoin(conversations, eq(conversations.id, sessions.conversationId))
      .where(
        and(
          eq(conversations.agent, agent),
          inArray(outboundMessages.state, ['pending', 'sending']),
        ),
      )
      .limit(1)
    return row !== undefined
  })

export const releaseAllSendingOutbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  yield* db
    .update(outboundMessages)
    .set({ state: 'pending' })
    .where(eq(outboundMessages.state, 'sending'))
})

type Delivering = { readonly id: number; readonly conversationId: ConversationId }

/** 部分を送った記録。送り直しは、記録のある部分を飛ばして続きから出す */
export type PartReceipt =
  | { readonly kind: 'post'; readonly index: number; readonly platformMessageId: string }
  | { readonly kind: 'file'; readonly index: number }

/**
 * 投稿は既に出ているので、行が `sending` でなくなっていても残す。
 * 根がまだ無いスレッドは、1 つ目の部分を根にする。同じ transaction なので、投稿の記録と根は離れない。
 */
export const recordPart = (message: Delivering, receipt: PartReceipt) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    if (receipt.kind === 'file') {
      yield* db
        .update(outboundMessages)
        .set({ deliveredFiles: receipt.index + 1 })
        .where(
          and(
            eq(outboundMessages.id, message.id),
            lt(outboundMessages.deliveredFiles, receipt.index + 1),
          ),
        )
      return
    }
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx
          .insert(outboundPosts)
          .values({
            outboundId: message.id,
            conversationId: message.conversationId,
            platformMessageId: receipt.platformMessageId,
          })
          .onConflictDoNothing()
        if (receipt.index !== 0) return
        const taken = alias(conversations, 'taken')
        const postColumn = threadRootColumn({ kind: 'thread', root: receipt.platformMessageId })
        yield* tx
          .update(conversations)
          .set({ threadRoot: postColumn })
          .where(
            and(
              eq(conversations.id, message.conversationId),
              like(conversations.threadRoot, unrootedColumnPattern),
              // 記録より先にそのスレッドへの返信が届くと、返信がその根の会話を作っている。根は付けず、返信はその会話で答える。
              notExists(
                tx
                  .select({ id: taken.id })
                  .from(taken)
                  .where(
                    and(
                      eq(taken.channel, conversations.channel),
                      eq(taken.agent, conversations.agent),
                      eq(taken.room, conversations.room),
                      eq(taken.threadRoot, postColumn),
                    ),
                  ),
              ),
            ),
          )
      }),
    )
  })

/** 届いた投稿の ts を、部分の順に */
export const postsOf = (outboundId: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select({ ts: outboundPosts.platformMessageId })
      .from(outboundPosts)
      .where(eq(outboundPosts.outboundId, outboundId))
      .orderBy(asc(outboundPosts.id))
    return rows.map((r) => r.ts)
  })

const settle = (id: number, state: 'delivered' | 'failed') =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(outboundMessages)
      .set({ state })
      .where(and(eq(outboundMessages.id, id), eq(outboundMessages.state, 'sending')))
  })

export const markDelivered = (id: number) => settle(id, 'delivered')

export const listLiveStagedFolders = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  const rows = yield* db
    .select({ attachments: outboundMessages.attachments })
    .from(outboundMessages)
    .where(
      and(
        inArray(outboundMessages.state, ['pending', 'sending']),
        isNotNull(outboundMessages.attachments),
      ),
    )
  return new Set(rows.flatMap((r) => (r.attachments ?? []).map((a) => dirname(a.staged))))
})

export const releaseOutbound = (id: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db
      .update(outboundMessages)
      .set({ state: 'pending' })
      .where(and(eq(outboundMessages.id, id), eq(outboundMessages.state, 'sending')))
  })

/** 出し終えていた部分の投稿は、部分ごとの記録として残っている */
export const markUndeliverable = (id: number) => settle(id, 'failed')

export type HistoryEntry = {
  readonly from: 'user' | 'agent'
  readonly name: string | null
  /** 受信の送り手の id と、利用者本人かどうか。エージェントの返事では null */
  readonly sender: { readonly id: string; readonly isUser: boolean } | null
  readonly text: string
  readonly at: Date
  readonly attachments: readonly AttachmentView[]
}

/** 会話履歴に残すのは名前・種類・参照だけで、中身も置き場も出さない。送信は参照を持たない */
export type AttachmentView = { readonly name: string; readonly type: string; readonly ref?: string }

export const attachmentViews = (
  attachments: readonly (AttachmentRef | OutboundAttachment)[] | null,
): readonly AttachmentView[] =>
  (attachments ?? []).map((a) => ({
    name: a.name,
    type: a.type,
    ...('ref' in a && { ref: a.ref }),
  }))

const receivedEntry = (r: InboundRow): HistoryEntry => ({
  from: 'user',
  name: r.senderName,
  sender: { id: r.sender, isUser: r.fromUser },
  text: r.body,
  at: r.receivedAt,
  attachments: attachmentViews(r.attachments),
})

const sentEntry = (o: {
  readonly body: string
  readonly at: Date
  readonly attachments: readonly OutboundAttachment[] | null
}): HistoryEntry => ({
  from: 'agent',
  name: null,
  sender: null,
  text: o.body,
  at: o.at,
  attachments: attachmentViews(o.attachments),
})

/**
 * 組み直しと分岐の引き継ぎに使う、会話の 1 つのやり直しの世代の発言を、古い順に直近の `limit` 件返す。
 * `currentTurnId` を渡すと、そのターンの受信と、まだターンに割り当てられていない受信を入れない。
 * threads 型の本流のメンションは、それを根とするスレッドの最初の受信なので、本流の発言として入れる。
 */
export const listHistory = (
  session: { readonly conversationId: ConversationId; readonly afterReset: number },
  currentTurnId: TurnId | undefined,
  limit: number,
  branch?: {
    /** この時刻より後の発言は入れない（ms） */
    readonly until: number
    /** 分岐するスレッド。その根は、スレッドの最初の受信として渡るので入れない */
    readonly thread: ConversationId
  },
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const { conversationId, afterReset: resets } = session
    const until = branch && lte(inboundMessages.receivedAt, new Date(branch.until))
    const own = and(
      eq(inboundMessages.conversationId, conversationId),
      eq(inboundMessages.afterReset, resets),
    )
    // 根の受信はスレッドの Reset の世代を持つので、親のどの世代の発言かは、スレッドが分岐したときの手がかりで決める。
    // 手がかりは根のメンションで始まったスレッドにだけあるので、本流に残した根を加わる前の発言として写したスレッドは入らず、二重にならない。
    const mentionRoot = exists(
      db
        .select({ id: conversations.id })
        .from(conversations)
        .innerJoin(sessions, eq(sessions.conversationId, conversations.id))
        .where(
          and(
            eq(conversations.id, inboundMessages.conversationId),
            eq(conversations.parentId, conversationId),
            eq(conversations.threadRoot, inboundMessages.platformMessageId),
            branch && ne(conversations.id, branch.thread),
            sql`json_extract(${sessions.branch}, '$.parentResets') = ${resets}`,
          ),
        ),
    )
    const received = yield* db
      .select()
      .from(inboundMessages)
      .where(
        and(
          or(own, mentionRoot),
          currentTurnId === undefined
            ? undefined
            : and(isNotNull(inboundMessages.turnId), ne(inboundMessages.turnId, currentTurnId)),
          until,
        ),
      )
    const sent = yield* db
      .select({
        body: outboundMessages.body,
        at: outboundMessages.createdAt,
        attachments: outboundMessages.attachments,
      })
      .from(outboundMessages)
      .innerJoin(sessions, eq(sessions.id, outboundMessages.sessionId))
      .where(
        and(
          eq(sessions.conversationId, conversationId),
          eq(sessions.afterReset, resets),
          inArray(outboundMessages.kind, ['final', 'progress']),
          // 届ける前の返事も入れる。分岐した子は、親の返事が届くのを待たずに動き出す。
          ne(outboundMessages.state, 'failed'),
          branch && lte(outboundMessages.createdAt, new Date(branch.until)),
        ),
      )
    const entries = [...received.map(receivedEntry), ...sent.map(sentEntry)]
    return entries.toSorted((a, b) => a.at.getTime() - b.at.getTime()).slice(-limit)
  })
