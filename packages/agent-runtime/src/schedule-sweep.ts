import { and, eq, isNotNull, isNull, lte } from 'drizzle-orm'
import { Effect } from 'effect'

import { next } from './schedule-rule.ts'
import {
  type ScheduleRow,
  type SessionTarget,
  ensureActiveSession,
  parentAccessOf,
} from './schedule-store.ts'
import { inboundMessages, occurrences, schedules } from './schema.ts'
import { AgentRuntimeDb, type Transaction, isAllowed, resetsOf } from './store.ts'

type Outcome = (typeof occurrences.$inferInsert)['outcome']

const batch = 500

/** 前の回の起こす行がまだ答えられていない */
const previousIsRunning = (tx: Transaction, scheduleId: number) =>
  tx
    .select({ id: inboundMessages.id })
    .from(inboundMessages)
    .innerJoin(occurrences, eq(occurrences.id, inboundMessages.occurrenceId))
    .where(
      and(
        eq(occurrences.scheduleId, scheduleId),
        eq(occurrences.outcome, 'woke'),
        isNull(inboundMessages.outcome),
      ),
    )
    .limit(1)
    .pipe(Effect.map((rows) => rows.length > 0))

const sweepOne = (id: number, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [schedule] = yield* tx.select().from(schedules).where(eq(schedules.id, id))
        if (
          !schedule ||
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
            .returning({ id: occurrences.id })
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
        const outcome = yield* decide(tx, schedule, last, now)
        const [occurrence] = yield* record(last, outcome)
        let target: SessionTarget | undefined
        if (occurrence && outcome === 'woke') {
          target = yield* ensureActiveSession(tx, schedule.conversationId)
          yield* tx.insert(inboundMessages).values({
            conversationId: schedule.conversationId,
            platformMessageId: `occurrence:${occurrence.id}`,
            sender: schedule.registrant,
            senderName: schedule.registrantName,
            fromUser: schedule.registrantIsUser,
            mentioned: true,
            wakes: true,
            body: schedule.request,
            receivedAt: new Date(now),
            occurrenceId: occurrence.id,
            afterReset: resetsOf(schedule.conversationId),
          })
        }
        yield* tx
          .update(schedules)
          .set(
            at === undefined
              ? { state: 'ended', endReason: 'done', nextAt: null }
              : { nextAt: new Date(at) },
          )
          .where(eq(schedules.id, id))
        return target
      }),
    )
  })

const decide = (tx: Transaction, schedule: ScheduleRow, last: number, now: number) =>
  Effect.gen(function* () {
    if (now - last > schedule.lateLimitMs) return 'late' satisfies Outcome
    if (yield* previousIsRunning(tx, schedule.id)) return 'overlap' satisfies Outcome
    const access = yield* parentAccessOf(tx, schedule.conversationId)
    if (!isAllowed(access, schedule.registrantIsUser)) return 'access' satisfies Outcome
    return 'woke' satisfies Outcome
  })

/** 期限の来た予定を 1 件ずつ別の transaction で処理する。起こす行を書いた Session を返す */
export const sweepSchedules = (now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const due = yield* db
      .select({ id: schedules.id })
      .from(schedules)
      .where(
        and(
          eq(schedules.state, 'active'),
          isNotNull(schedules.nextAt),
          lte(schedules.nextAt, new Date(now)),
        ),
      )
      .orderBy(schedules.nextAt, schedules.id)
    const targets: SessionTarget[] = []
    for (const { id } of due) {
      const target = yield* sweepOne(id, now).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`schedule ${id} sweep failed`, cause).pipe(Effect.as(undefined)),
        ),
      )
      if (target && !targets.some((t) => t.id === target.id)) targets.push(target)
    }
    return targets
  })
