import { and, eq, gt, isNotNull, isNull, lt, lte, ne, or } from 'drizzle-orm'
import { Effect } from 'effect'

import { footnoteSeparator } from './outbound.ts'
import { absoluteTime, next, zoneOf } from './schedule-rule.ts'
import {
  type ScheduleRow,
  type SessionTarget,
  effectiveDelivery,
  ensureActiveSession,
  parentAccessOf,
  refreshCards,
  afterScheduleChange,
} from './schedule-store.ts'
import {
  type ConversationId,
  conversations,
  inboundMessages,
  occurrences,
  outboundMessages,
  scheduleNotices,
  schedules,
} from './schema.ts'
import {
  AgentRuntimeDb,
  type Transaction,
  isAllowed,
  resetsOf,
  toConversation,
  upsertThread,
} from './store.ts'

type Outcome = (typeof occurrences.$inferInsert)['outcome']

const batch = 500

const previousIsRunning = (tx: Transaction, scheduleId: number) =>
  tx
    .select({ id: occurrences.id })
    .from(occurrences)
    .leftJoin(inboundMessages, eq(inboundMessages.occurrenceId, occurrences.id))
    .where(
      and(
        eq(occurrences.scheduleId, scheduleId),
        or(
          eq(occurrences.outcome, 'checking'),
          and(
            eq(occurrences.outcome, 'woke'),
            isNotNull(inboundMessages.id),
            isNull(inboundMessages.outcome),
          ),
        ),
      ),
    )
    .limit(1)
    .pipe(Effect.map((rows) => rows.length > 0))

const lateUnstartedChecks = (tx: Transaction, schedule: ScheduleRow, now: number) =>
  tx
    .update(occurrences)
    .set({ outcome: 'late' })
    .where(
      and(
        eq(occurrences.scheduleId, schedule.id),
        eq(occurrences.outcome, 'checking'),
        isNull(occurrences.checkStartedAt),
        lt(occurrences.scheduledAt, new Date(now - schedule.lateLimitMs)),
      ),
    )

const sweepOne = (id: number, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [schedule] = yield* tx.select().from(schedules).where(eq(schedules.id, id))
        if (!schedule || schedule.state === 'ended') return undefined
        const expiresAt = schedule.expiresAt
        if (expiresAt !== null && expiresAt.getTime() <= now) {
          yield* tx
            .update(schedules)
            .set({ state: 'ended', endReason: 'expired', nextAt: null })
            .where(eq(schedules.id, id))
          yield* tx
            .insert(scheduleNotices)
            .values({ scheduleId: id, kind: 'expired', eventAt: expiresAt })
            .onConflictDoNothing()
          yield* afterScheduleChange(tx, id)
          return { target: undefined, noticeAgent: schedule.agent, checks: [], outbound: false }
        }
        if (
          schedule.state !== 'active' ||
          schedule.nextAt === null ||
          schedule.nextAt.getTime() > now
        )
          return undefined
        const due: number[] = []
        let at: number | undefined = schedule.nextAt.getTime()
        while (at !== undefined && at <= now) {
          due.push(at)
          at = next(schedule.rule, at)
        }
        const last = due.at(-1)!
        const record = (scheduledAt: number, outcome: Outcome) =>
          tx
            .insert(occurrences)
            .values({
              scheduleId: id,
              scheduledAt: new Date(scheduledAt),
              recordedAt: new Date(now),
              outcome,
            })
            .onConflictDoNothing()
            .returning()
        const missed = due.slice(0, -1)
        for (let i = 0; i < missed.length; i += batch)
          yield* tx
            .insert(occurrences)
            .values(
              missed.slice(i, i + batch).map((scheduledAt) => ({
                scheduleId: id,
                scheduledAt: new Date(scheduledAt),
                recordedAt: new Date(now),
                outcome: 'late' as const,
              })),
            )
            .onConflictDoNothing()
        yield* lateUnstartedChecks(tx, schedule, now)
        const decided = yield* decide(tx, schedule, last, now)
        // 確認は外への要求を待つので、この transaction の中では流さず checking として残す
        const outcome = decided === 'woke' && schedule.check !== null ? 'checking' : decided
        const [occurrence] = yield* record(last, outcome)
        const checking = occurrence !== undefined && outcome === 'checking'
        const target =
          occurrence && outcome === 'woke'
            ? yield* deliverWake(tx, schedule, occurrence.id, now)
            : undefined
        const missedAll = occurrence !== undefined && outcome === 'late'
        if (missedAll)
          yield* noticeLate(tx, schedule, occurrence, at === undefined ? null : new Date(at), now)
        // once の予定を確認の間も止めたり消したりできるよう、確認が終わるまで予定を終えない
        const finishing = at === undefined && !checking
        yield* tx
          .update(schedules)
          .set(
            at !== undefined
              ? { nextAt: new Date(at) }
              : checking
                ? { nextAt: null }
                : { state: 'ended', endReason: 'done', nextAt: null },
          )
          .where(eq(schedules.id, id))
        if (finishing) yield* refreshCards(tx, id)
        return {
          target,
          noticeAgent: undefined,
          checks: occurrence && checking ? [occurrence.id] : [],
          outbound: missedAll,
        }
      }),
    )
  })

/** 最新の回まで見送ったときだけ知らせる。後ろに回が残るなら、その回の結果に任せる */
export const noticeLate = (
  tx: Transaction,
  schedule: ScheduleRow,
  occurrence: typeof occurrences.$inferSelect,
  nextAt: Date | null,
  now: number,
) =>
  Effect.gen(function* () {
    // 見回りがまだ取り戻していない回は、見回りが記録するときに決める
    if (nextAt !== null && nextAt.getTime() <= now) return
    const [later] = yield* tx
      .select({ id: occurrences.id })
      .from(occurrences)
      .where(
        and(
          eq(occurrences.scheduleId, schedule.id),
          gt(occurrences.scheduledAt, occurrence.scheduledAt),
        ),
      )
      .limit(1)
    if (later) return
    // 利用許可の無い会話には、時刻どおりの回（access）と同じく何も出さない
    if (!isAllowed(yield* parentAccessOf(tx, schedule.conversationId), schedule.registrantIsUser))
      return
    const upcoming =
      nextAt !== null && (schedule.expiresAt === null || nextAt < schedule.expiresAt)
        ? nextAt
        : null
    const zone = zoneOf(schedule.rule)
    const session = yield* ensureActiveSession(tx, schedule.conversationId)
    yield* tx
      .insert(outboundMessages)
      .values({
        sessionId: session.id,
        turnId: null,
        kind: 'notice',
        body: [
          `*「${schedule.summary}」の予定を見送りました*`,
          `${absoluteTime(occurrence.scheduledAt.getTime(), zone, now)} の回は、予定の時刻から大きく遅れたため起こしませんでした。Mac のスリープなどで Kurumi が止まっていると、こうなります。`,
          upcoming === null
            ? 'この予定に、次の回はありません。'
            : `次の回は ${absoluteTime(upcoming.getTime(), zone, now)} です。`,
          `${footnoteSeparator}kurumi schedule show ${schedule.id}`,
        ].join('\n'),
        idempotencyKey: `late:${occurrence.id}`,
        state: 'pending',
      })
      .onConflictDoNothing()
  })

export const deliverWake = (
  tx: Transaction,
  schedule: ScheduleRow,
  occurrenceId: number,
  now: number,
) =>
  Effect.gen(function* () {
    const [destinationRow] = yield* tx
      .select()
      .from(conversations)
      .where(eq(conversations.id, schedule.conversationId))
    const destination = destinationRow && toConversation(destinationRow)
    let conversationId = schedule.conversationId
    if (effectiveDelivery(schedule, destination!) === 'new-post') {
      const [parentRow] = yield* tx
        .select()
        .from(conversations)
        .where(eq(conversations.id, destination!.parentId ?? destination!.id))
      const parent = parentRow && toConversation(parentRow)
      const thread = yield* upsertThread(tx, parent!, { kind: 'unrooted', occurrenceId }, 'agent')
      conversationId = thread.id
    }
    return yield* wakeOccurrence(tx, schedule, occurrenceId, conversationId, now)
  })

const wakeOccurrence = (
  tx: Transaction,
  schedule: ScheduleRow,
  occurrenceId: number,
  conversationId: ConversationId,
  receivedAt: number,
) =>
  Effect.gen(function* () {
    const session = yield* ensureActiveSession(tx, conversationId)
    yield* tx.insert(inboundMessages).values({
      conversationId,
      platformMessageId: `occurrence:${occurrenceId}`,
      sender: schedule.registrant,
      senderName: schedule.registrantName,
      fromUser: schedule.registrantIsUser,
      mentioned: true,
      wakes: true,
      body: schedule.request,
      receivedAt: new Date(receivedAt),
      occurrenceId,
      afterReset: resetsOf(conversationId),
    })
    return session
  })

/** checking の回の結果を決めるときは、その回自身を重なりに数えないよう overlapRule を外す */
export const decide = (
  tx: Transaction,
  schedule: ScheduleRow,
  last: number,
  now: number,
  overlapRule = true,
) =>
  Effect.gen(function* () {
    if (now - last > schedule.lateLimitMs) return 'late' satisfies Outcome
    if (overlapRule && (yield* previousIsRunning(tx, schedule.id)))
      return 'overlap' satisfies Outcome
    const access = yield* parentAccessOf(tx, schedule.conversationId)
    if (!isAllowed(access, schedule.registrantIsUser)) return 'access' satisfies Outcome
    return 'woke' satisfies Outcome
  })

/** 1 件の失敗でほかの予定まで巻き戻さないよう、期限の来た予定を 1 件ずつ別の transaction で処理する */
export const sweepSchedules = (now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const due = yield* db
      .select({ id: schedules.id })
      .from(schedules)
      .where(
        or(
          and(eq(schedules.state, 'active'), lte(schedules.nextAt, new Date(now))),
          and(ne(schedules.state, 'ended'), lte(schedules.expiresAt, new Date(now))),
        ),
      )
      .orderBy(schedules.nextAt, schedules.id)
    const targets: SessionTarget[] = []
    const noticeAgents = new Set<string>()
    const checks: number[] = []
    let outbound = false
    for (const { id } of due) {
      const swept = yield* sweepOne(id, now).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`schedule ${id} sweep failed`, cause).pipe(Effect.as(undefined)),
        ),
      )
      const target = swept?.target
      if (target && !targets.some((t) => t.id === target.id)) targets.push(target)
      if (swept?.noticeAgent) noticeAgents.add(swept.noticeAgent)
      checks.push(...(swept?.checks ?? []))
      outbound ||= swept?.outbound ?? false
    }
    return { targets, noticeAgents: [...noticeAgents], checks, outbound }
  })
