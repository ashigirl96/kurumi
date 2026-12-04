import { and, desc, eq, or, sql } from 'drizzle-orm'
import { Data, Effect } from 'effect'

import { type Rule, defaultLateLimitMs, next, preview } from './schedule-rule.ts'
import {
  type ConversationId,
  conversations,
  inboundMessages,
  occurrences,
  schedules,
  sessions,
} from './schema.ts'
import { newSessionRow } from './session-setup.ts'
import {
  AgentRuntimeDb,
  type ConversationRow,
  type Transaction,
  isAllowed,
  resetsOf,
} from './store.ts'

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
  readonly registrant: Actor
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
        if (!input.registrant.isUser)
          return yield* new ScheduleRefused({ reason: '利用者以外の登録はまだ開いていない' })
        const access = yield* parentAccessOf(tx, input.conversationId)
        if (!isAllowed(access, input.registrant.isUser))
          return yield* new ScheduleRefused({ reason: '届け先の会話は許可されていない' })
        const first = next(input.rule, now)
        if (first === undefined) return yield* new ScheduleRefused({ reason: '次の時刻が無い' })
        const [schedule] = yield* tx
          .insert(schedules)
          .values({
            agent: input.agent,
            conversationId: input.conversationId,
            registeredIn: input.registeredIn ?? null,
            delivery: input.delivery ?? 'here',
            request: input.request,
            rule: input.rule,
            registrant: input.registrant.id,
            registrantName: input.registrant.name,
            registrantIsUser: input.registrant.isUser,
            nextAt: new Date(first),
            lateLimitMs: input.lateLimitMs ?? defaultLateLimitMs(input.rule),
            createdAt: new Date(now),
          })
          .returning()
        return { schedule: schedule!, preview: preview(input.rule, now) }
      }),
    )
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
const changeSchedule = (change: Change, id: number, actor: Actor, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [schedule] = yield* tx.select().from(schedules).where(eq(schedules.id, id))
        if (!schedule) return yield* new ScheduleRefused({ reason: `予定 ${id} は無い` })
        if (!may(change === 'remove' ? 'remove' : 'change', actor, schedule))
          return yield* new ScheduleRefused({ reason: 'この操作は利用者だけができる' })
        return (yield* apply(tx, change, schedule, now)).length > 0
      }),
    )
  })

export const pauseSchedule = (id: number, actor: Actor, now: number) =>
  changeSchedule('pause', id, actor, now)
export const resumeSchedule = (id: number, actor: Actor, now: number) =>
  changeSchedule('resume', id, actor, now)
export const removeSchedule = (id: number, actor: Actor, now: number) =>
  changeSchedule('remove', id, actor, now)

export type SchedulePatch = {
  readonly delivery?: ScheduleRow['delivery']
  readonly request?: string
  readonly lateLimitMs?: number
}

/** 次の回から効く。値が変わったときだけ true。二度押しや終わった予定は何も変えない */
export const setSchedule = (id: number, actor: Actor, patch: SchedulePatch) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [schedule] = yield* tx.select().from(schedules).where(eq(schedules.id, id))
        if (!schedule) return yield* new ScheduleRefused({ reason: `予定 ${id} は無い` })
        if (!may('change', actor, schedule))
          return yield* new ScheduleRefused({ reason: 'この操作は利用者だけができる' })
        const differs = [
          patch.delivery !== undefined && sql`${schedules.delivery} <> ${patch.delivery}`,
          patch.request !== undefined && sql`${schedules.request} <> ${patch.request}`,
          patch.lateLimitMs !== undefined && sql`${schedules.lateLimitMs} <> ${patch.lateLimitMs}`,
        ].filter((c) => c !== false)
        if (differs.length === 0) return false
        const changed = yield* tx
          .update(schedules)
          .set(patch)
          .where(and(eq(schedules.id, id), sql`${schedules.state} <> 'ended'`, or(...differs)))
          .returning({ id: schedules.id })
        return changed.length > 0
      }),
    )
  })

/** 届け先の部屋とスレッドの根を添える。親の会話の根は '' */
export const listSchedules = (filter: { readonly agent?: string } = {}) =>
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
      .where(filter.agent === undefined ? undefined : eq(schedules.agent, filter.agent))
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
