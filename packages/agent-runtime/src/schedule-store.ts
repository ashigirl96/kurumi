import { and, desc, eq, ne, or, sql } from 'drizzle-orm'
import { Data, Effect } from 'effect'

import {
  type Rule,
  defaultLateLimitMs,
  describeRule,
  next,
  preview,
  readableTime,
  zoneOf,
} from './schedule-rule.ts'
import {
  type ConversationId,
  conversations,
  inboundMessages,
  occurrences,
  outboundMessages,
  outboundPosts,
  schedules,
  sessions,
  turns,
  type TurnId,
} from './schema.ts'
import { visibleTo } from './search.ts'
import { newSessionRow } from './session-setup.ts'
import {
  AgentRuntimeDb,
  type ConversationRow,
  type Transaction,
  isAllowed,
  resetsOf,
} from './store.ts'

/** 登録メッセージの中身。送るときの DB の状態から作る */
export type ScheduleCard = {
  readonly scheduleId: number
  readonly request: string
  readonly rule: string
  readonly times: readonly string[]
  readonly delivery: 'here' | 'new-post'
  readonly switchable: boolean
  readonly state: 'active' | 'paused' | 'ended'
  /** 書き直しのとき、最初の登録メッセージの ts。無ければ新しく投稿する */
  readonly updateTs: string | undefined
}

export type ScheduleRow = typeof schedules.$inferSelect

export type Actor = {
  readonly id: string
  readonly name: string | null
  readonly isUser: boolean
}

export class ScheduleRefused extends Data.TaggedError('ScheduleRefused')<{
  readonly reason: string
}> {}

export type SessionTarget = { readonly id: string; readonly conversationId: ConversationId }

export const ensureActiveSession = (tx: Transaction, conversationId: ConversationId) =>
  Effect.gen(function* () {
    const [existing] = yield* tx
      .select({ id: sessions.id, conversationId: sessions.conversationId })
      .from(sessions)
      .where(and(eq(sessions.conversationId, conversationId), eq(sessions.status, 'active')))
    if (existing) return existing satisfies SessionTarget
    const created = newSessionRow(conversationId)
    yield* tx.insert(sessions).values({ ...created, afterReset: resetsOf(conversationId) })
    return { id: created.id, conversationId } satisfies SessionTarget
  })

/** 利用許可は親の会話に持つので、スレッドでも親から読む */
export const parentAccessOf = (tx: Transaction, conversationId: ConversationId) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({
        access: sql<
          'user' | 'everyone' | null
        >`(select parent.access from conversations as parent where parent.id = coalesce(${conversations.parentId}, ${conversations.id}))`,
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
    return row?.access ?? undefined
  })

const isThreadsMainStream = (conversation: ConversationRow) =>
  conversation.threadRoot === '' &&
  conversation.kind === 'channel' &&
  conversation.style === 'threads'

/** 本流のメンションの無い発言は読まれないので、threads 型の部屋の本流では、here でも本流に根を出して続きをスレッドで答える */
export const effectiveDelivery = (schedule: ScheduleRow, destination: ConversationRow) =>
  isThreadsMainStream(destination) ? 'new-post' : schedule.delivery

/** 登録した人を、道具を呼んだターンに割り当てた全部の行（残しただけの発言を含む）から Host が決める */
export type TurnActor = { readonly turnId: TurnId }

export const registrantOfTurn = (tx: Transaction, turnId: TurnId) =>
  Effect.gen(function* () {
    const [turn] = yield* tx.select({ state: turns.state }).from(turns).where(eq(turns.id, turnId))
    if (turn?.state !== 'running')
      return yield* new ScheduleRefused({ reason: 'このターンは動いていない' })
    const rows = yield* tx
      .select({
        sender: inboundMessages.sender,
        name: inboundMessages.senderName,
        fromUser: inboundMessages.fromUser,
        occurrenceId: inboundMessages.occurrenceId,
      })
      .from(inboundMessages)
      .where(eq(inboundMessages.turnId, turnId))
    if (rows.length === 0)
      return yield* new ScheduleRefused({ reason: '受信の無いターンでは、誰の頼みか決められない' })
    if (rows.some((r) => r.occurrenceId !== null))
      return yield* new ScheduleRefused({ reason: '予定の回のターンでは、予定を扱えない' })
    if (new Set(rows.map((r) => r.sender)).size > 1)
      return yield* new ScheduleRefused({
        reason: '複数の人の発言を含むターンでは、誰の頼みか決められない',
      })
    const [first] = rows
    return {
      id: first!.sender,
      name: first!.name,
      isUser: rows.every((r) => r.fromUser),
    } satisfies Actor
  })

// 道具は、ターンの会話から見える会話に届く予定だけを扱う。見えない予定は、無い予定と同じに断って中身を漏らさない。
const visibleFromTurn = (turnId: TurnId) =>
  sql`exists (select 1 from conversations c where c.id = ${schedules.conversationId} and ${visibleTo(
    sql`(select s.conversation_id from turns t join sessions s on s.id = t.session_id where t.id = ${turnId})`,
  )})`

const findSchedule = (tx: Transaction, id: number, who: Actor | TurnActor) =>
  tx
    .select()
    .from(schedules)
    .where(and(eq(schedules.id, id), 'turnId' in who ? visibleFromTurn(who.turnId) : undefined))

const actorOf = (tx: Transaction, who: Actor | TurnActor) =>
  'turnId' in who ? registrantOfTurn(tx, who.turnId) : Effect.succeed(who)

const may = (op: 'change' | 'remove', actor: Actor, schedule: ScheduleRow) =>
  actor.isUser || (op === 'remove' && actor.id === schedule.registrant)

export type NewSchedule = {
  readonly agent: string
  readonly conversationId: ConversationId
  readonly registeredIn?: ConversationId
  readonly request: string
  readonly rule: Rule
  readonly delivery?: ScheduleRow['delivery']
  readonly lateLimitMs?: number
  readonly registrant: Actor | TurnActor
}

export const registerSchedule = (input: NewSchedule, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [conversation] = yield* tx
          .select()
          .from(conversations)
          .where(eq(conversations.id, input.conversationId))
        if (!conversation || conversation.agent !== input.agent)
          return yield* new ScheduleRefused({ reason: '届け先の会話が見つからない' })
        const registrant = yield* actorOf(tx, input.registrant)
        if (!registrant.isUser)
          return yield* new ScheduleRefused({ reason: '利用者以外の登録はまだ開いていない' })
        const access = yield* parentAccessOf(tx, input.conversationId)
        if (!isAllowed(access, registrant.isUser))
          return yield* new ScheduleRefused({ reason: '届け先の会話は許可されていない' })
        const first = next(input.rule, now)
        if (first === undefined) return yield* new ScheduleRefused({ reason: '次の時刻が無い' })
        const shown = preview(input.rule, now)
        const [schedule] = yield* tx
          .insert(schedules)
          .values({
            agent: input.agent,
            conversationId: input.conversationId,
            registeredIn: input.registeredIn ?? null,
            delivery: input.delivery ?? 'here',
            request: input.request,
            rule: input.rule,
            registrant: registrant.id,
            registrantName: registrant.name,
            registrantIsUser: registrant.isUser,
            nextAt: new Date(first),
            lateLimitMs: input.lateLimitMs ?? defaultLateLimitMs(input.rule),
            createdAt: new Date(now),
            preview: shown,
          })
          .returning()
        const session = yield* ensureActiveSession(tx, input.conversationId)
        yield* enqueueCard(tx, schedule!.id, session.id, 0)
        return { schedule: schedule!, preview: shown }
      }),
    )
  })

const enqueueCard = (tx: Transaction, scheduleId: number, sessionId: string, revision: number) =>
  tx
    .insert(outboundMessages)
    .values({
      sessionId,
      turnId: null,
      kind: 'schedule',
      body: '',
      scheduleId,
      idempotencyKey: `schedule:${scheduleId}:${revision}`,
      state: 'pending',
    })
    .onConflictDoNothing()

/** 変更と同じ transaction で呼ぶ。最初の登録メッセージと同じ Session に積むので、書き直しが最初の投稿を追い越さない */
const rewriteCard = (tx: Transaction, schedule: ScheduleRow) =>
  Effect.gen(function* () {
    const [bumped] = yield* tx
      .update(schedules)
      .set({ revision: sql`${schedules.revision} + 1` })
      .where(eq(schedules.id, schedule.id))
      .returning({ revision: schedules.revision })
    const [first] = yield* tx
      .select({ sessionId: outboundMessages.sessionId })
      .from(outboundMessages)
      .where(
        and(eq(outboundMessages.scheduleId, schedule.id), eq(outboundMessages.kind, 'schedule')),
      )
      .orderBy(outboundMessages.id)
      .limit(1)
    const sessionId =
      first?.sessionId ?? (yield* ensureActiveSession(tx, schedule.conversationId)).id
    yield* enqueueCard(tx, schedule.id, sessionId, bumped!.revision)
  })

type Change = 'pause' | 'resume' | 'remove'

const apply = (tx: Transaction, change: Change, schedule: ScheduleRow, now: number) => {
  const target = (from: ScheduleRow['state']) =>
    and(eq(schedules.id, schedule.id), eq(schedules.state, from))
  if (change === 'pause')
    return tx
      .update(schedules)
      .set({ state: 'paused' })
      .where(target('active'))
      .returning({ id: schedules.id })
  if (change === 'remove')
    return tx
      .update(schedules)
      .set({ state: 'ended', endReason: 'removed', nextAt: null })
      .where(and(eq(schedules.id, schedule.id), sql`${schedules.state} <> 'ended'`))
      .returning({ id: schedules.id })
  // 止めていた間の回は作らない。次の時刻はその時点より後から求め直す。
  const at = next(schedule.rule, now)
  return tx
    .update(schedules)
    .set(
      at === undefined
        ? { state: 'ended', endReason: 'done', nextAt: null }
        : { state: 'active', nextAt: new Date(at) },
    )
    .where(target('paused'))
    .returning({ id: schedules.id })
}

/** 変わったときだけ true。二度押しや終わった予定は何も変えない */
const changeSchedule = (change: Change, id: number, who: Actor | TurnActor, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [schedule] = yield* findSchedule(tx, id, who)
        const actor = yield* actorOf(tx, who)
        if (!schedule) return yield* new ScheduleRefused({ reason: `予定 ${id} は無い` })
        if (!may(change === 'remove' ? 'remove' : 'change', actor, schedule))
          return yield* new ScheduleRefused({ reason: 'この操作は利用者だけができる' })
        const changed = (yield* apply(tx, change, schedule, now)).length > 0
        if (changed) yield* rewriteCard(tx, schedule)
        return changed
      }),
    )
  })

export const pauseSchedule = (id: number, actor: Actor | TurnActor, now: number) =>
  changeSchedule('pause', id, actor, now)
export const resumeSchedule = (id: number, actor: Actor | TurnActor, now: number) =>
  changeSchedule('resume', id, actor, now)
export const removeSchedule = (id: number, actor: Actor | TurnActor, now: number) =>
  changeSchedule('remove', id, actor, now)

export type SchedulePatch = {
  readonly delivery?: ScheduleRow['delivery']
  readonly request?: string
  readonly lateLimitMs?: number
  readonly rule?: Rule
}

/** 次の回から効く。値が変わったときだけ true。二度押しや終わった予定は何も変えない。規則を変えると、次の時刻と次の 3 回を now より後から求め直す */
export const setSchedule = (
  id: number,
  who: Actor | TurnActor,
  patch: SchedulePatch,
  now = Date.now(),
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [schedule] = yield* findSchedule(tx, id, who)
        const actor = yield* actorOf(tx, who)
        if (!schedule) return yield* new ScheduleRefused({ reason: `予定 ${id} は無い` })
        if (!may('change', actor, schedule))
          return yield* new ScheduleRefused({ reason: 'この操作は利用者だけができる' })
        const differs = [
          patch.delivery !== undefined && sql`${schedules.delivery} <> ${patch.delivery}`,
          patch.request !== undefined && sql`${schedules.request} <> ${patch.request}`,
          patch.lateLimitMs !== undefined && sql`${schedules.lateLimitMs} <> ${patch.lateLimitMs}`,
          patch.rule !== undefined && sql`${schedules.rule} <> ${JSON.stringify(patch.rule)}`,
        ].filter((c) => c !== false)
        if (differs.length === 0) return false
        const { rule, ...rest } = patch
        const first = rule === undefined ? undefined : next(rule, now)
        if (rule !== undefined && first === undefined)
          return yield* new ScheduleRefused({ reason: '次の時刻が無い' })
        const changed = yield* tx
          .update(schedules)
          .set({
            ...rest,
            ...(rule !== undefined && {
              rule,
              preview: preview(rule, now),
              ...(schedule.state === 'active' && { nextAt: new Date(first!) }),
            }),
          })
          .where(and(eq(schedules.id, id), sql`${schedules.state} <> 'ended'`, or(...differs)))
          .returning({ id: schedules.id })
        if (changed.length === 0) return false
        yield* rewriteCard(tx, schedule)
        return true
      }),
    )
  })

/** 届け先の部屋とスレッドの根を添える。親の会話の根は '' */
export const listSchedules = (
  filter: { readonly agent?: string; readonly visibleFrom?: TurnId } = {},
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select({
        schedule: schedules,
        room: conversations.room,
        threadRoot: conversations.threadRoot,
      })
      .from(schedules)
      .innerJoin(conversations, eq(conversations.id, schedules.conversationId))
      .where(
        and(
          filter.agent === undefined ? undefined : eq(schedules.agent, filter.agent),
          filter.visibleFrom === undefined ? undefined : visibleFromTurn(filter.visibleFrom),
        ),
      )
      .orderBy(schedules.id)
    return rows.map(({ schedule, room, threadRoot }) => ({ ...schedule, room, threadRoot }))
  })

/** `woke` は起こす行を書いたことだけを表す。答え終えたかは、受信の行の結果で見る */
export const listOccurrences = (scheduleId: number, limit: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db
      .select({
        id: occurrences.id,
        scheduledAt: occurrences.scheduledAt,
        recordedAt: occurrences.recordedAt,
        outcome: occurrences.outcome,
        turnId: inboundMessages.turnId,
        inboundOutcome: inboundMessages.outcome,
      })
      .from(occurrences)
      .leftJoin(inboundMessages, eq(inboundMessages.occurrenceId, occurrences.id))
      .where(eq(occurrences.scheduleId, scheduleId))
      .orderBy(desc(occurrences.scheduledAt))
      .limit(limit)
  })

/** 押された投稿が、この Agent の、この部屋の登録メッセージなら、その予定の id */
export const scheduleOfPost = (agent: string, room: string, ts: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({ id: schedules.id })
      .from(outboundPosts)
      .innerJoin(outboundMessages, eq(outboundMessages.id, outboundPosts.outboundId))
      .innerJoin(schedules, eq(schedules.id, outboundMessages.scheduleId))
      .innerJoin(conversations, eq(conversations.id, outboundPosts.conversationId))
      .where(
        and(
          eq(outboundPosts.platformMessageId, ts),
          eq(outboundMessages.kind, 'schedule'),
          eq(conversations.room, room),
          eq(conversations.agent, agent),
          eq(schedules.agent, agent),
          eq(schedules.conversationId, outboundPosts.conversationId),
        ),
      )
    return row?.id
  })

/** 登録メッセージを送るときの中身。最初の登録メッセージの ts があれば、それを書き直す */
export const scheduleCardOf = (outboundId: number, scheduleId: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({ schedule: schedules, destination: conversations })
      .from(schedules)
      .innerJoin(conversations, eq(conversations.id, schedules.conversationId))
      .where(eq(schedules.id, scheduleId))
    const [first] = yield* db
      .select({ ts: outboundPosts.platformMessageId })
      .from(outboundPosts)
      .innerJoin(outboundMessages, eq(outboundMessages.id, outboundPosts.outboundId))
      .where(
        and(
          eq(outboundMessages.scheduleId, scheduleId),
          eq(outboundMessages.kind, 'schedule'),
          ne(outboundMessages.id, outboundId),
        ),
      )
      .orderBy(outboundMessages.id, outboundPosts.id)
      .limit(1)
    const { schedule, destination } = row!
    const zone = zoneOf(schedule.rule)
    return {
      scheduleId,
      request: schedule.request,
      rule: describeRule(schedule.rule),
      times: (schedule.preview ?? []).map((t) => readableTime(t, zone)),
      delivery: schedule.delivery,
      switchable: !isThreadsMainStream(destination),
      state: schedule.state,
      updateTs: first?.ts,
    } satisfies ScheduleCard
  })

/** 利用者はターンの会話から見える動いている予定を全部、それ以外の人は自分が登録した分だけ見える */
export const listSchedulesForTurn = (turnId: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const actor = yield* db.transaction((tx) => registrantOfTurn(tx, turnId))
    const rows = yield* listSchedules({ visibleFrom: turnId })
    return rows.filter((r) => r.state !== 'ended' && (actor.isUser || r.registrant === actor.id))
  })
