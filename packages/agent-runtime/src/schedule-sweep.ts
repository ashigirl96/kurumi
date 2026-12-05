import { and, eq, isNull, lt, lte, ne, or } from 'drizzle-orm'
import { Effect } from 'effect'

import { decide, deliverWake, noticeLate } from './occurrence-outcome.ts'
import { next } from './schedule-rule.ts'
import {
  type ScheduleRow,
  type SessionTarget,
  refreshCards,
  afterScheduleChange,
} from './schedule-store.ts'
import { occurrences, scheduleNotices, schedules } from './schema.ts'
import { AgentRuntimeDb, type Transaction } from './store.ts'

type Outcome = (typeof occurrences.$inferInsert)['outcome']

const batch = 500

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
