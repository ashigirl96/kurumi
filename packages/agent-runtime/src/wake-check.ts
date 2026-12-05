import { and, desc, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm'
import { Effect } from 'effect'

import {
  type CheckFailure,
  type CheckJob,
  type CheckVerdict,
  failureReason,
  failureText,
} from './check-verdict.ts'
import { decide, deliverWake, noticeLate } from './occurrence-outcome.ts'
import { footnoteSeparator } from './outbound.ts'
import { absoluteTime, zoneOf } from './schedule-rule.ts'
import { type ScheduleRow, endIfFinished, ensureActiveSession } from './schedule-store.ts'
import { occurrences, outboundMessages, schedules } from './schema.ts'
import { AgentRuntimeDb, type Transaction } from './store.ts'

const checkingRow = (tx: Transaction, occurrenceId: number, unstarted = false) =>
  tx
    .select({ occurrence: occurrences, schedule: schedules })
    .from(occurrences)
    .innerJoin(schedules, eq(schedules.id, occurrences.scheduleId))
    .where(
      and(
        eq(occurrences.id, occurrenceId),
        eq(occurrences.outcome, 'checking'),
        unstarted ? isNull(occurrences.checkStartedAt) : undefined,
      ),
    )

const lateIfExpired = (
  tx: Transaction,
  occurrence: typeof occurrences.$inferSelect,
  schedule: ScheduleRow,
  now: number,
) =>
  Effect.gen(function* () {
    if (now - occurrence.scheduledAt.getTime() <= schedule.lateLimitMs) return false
    yield* tx.update(occurrences).set({ outcome: 'late' }).where(eq(occurrences.id, occurrence.id))
    yield* endIfFinished(tx, schedule.id)
    yield* noticeLate(tx, schedule, occurrence, schedule.nextAt, now)
    return true
  })

/** 外への要求を出した確認を流し直さないよう、始めた印は Connector Sandbox を起こす前に書く */
export const startCheck = (occurrenceId: number, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* checkingRow(tx, occurrenceId, true)
        if (!row) return undefined
        const { occurrence, schedule } = row
        if (yield* lateIfExpired(tx, occurrence, schedule, now)) return 'late' as const
        yield* tx
          .update(occurrences)
          .set({ checkStartedAt: new Date(now) })
          .where(eq(occurrences.id, occurrenceId))
        const [earlier] = yield* tx
          .select({ scheduledAt: occurrences.scheduledAt })
          .from(occurrences)
          .where(
            and(
              eq(occurrences.scheduleId, schedule.id),
              lt(occurrences.scheduledAt, occurrence.scheduledAt),
              inArray(occurrences.checkResult, ['wake', 'quiet']),
            ),
          )
          .orderBy(desc(occurrences.scheduledAt))
          .limit(1)
        return {
          owner: { kind: 'occurrence', occurrenceId },
          agent: schedule.agent,
          connection: schedule.check!.connection,
          script: schedule.check!.script,
          input: {
            now: occurrence.scheduledAt.toISOString(),
            since: (earlier?.scheduledAt ?? schedule.createdAt).toISOString(),
            state: schedule.checkState ?? null,
          },
        } satisfies CheckJob
      }),
    )
  })

const noticeFirstFailure = (
  tx: Transaction,
  schedule: ScheduleRow,
  occurrence: typeof occurrences.$inferSelect,
  failure: CheckFailure,
  now: number,
) =>
  Effect.gen(function* () {
    const [previous] = yield* tx
      .select({ result: occurrences.checkResult })
      .from(occurrences)
      .where(
        and(
          eq(occurrences.scheduleId, schedule.id),
          lt(occurrences.scheduledAt, occurrence.scheduledAt),
          isNotNull(occurrences.checkResult),
        ),
      )
      .orderBy(desc(occurrences.scheduledAt))
      .limit(1)
    if (previous?.result === 'failed') return false
    const session = yield* ensureActiveSession(tx, schedule.conversationId)
    const nextAt = schedule.state === 'active' ? schedule.nextAt : null
    yield* tx
      .insert(outboundMessages)
      .values({
        sessionId: session.id,
        turnId: null,
        kind: 'notice',
        body: [
          `*「${schedule.summary}」の予定を起こせませんでした*`,
          `起こす前の確認が失敗しました。理由: ${failureReason(failure)}。`,
          nextAt === null
            ? 'この予定に、次の回はありません。'
            : `次に確かめるのは ${absoluteTime(nextAt.getTime(), zoneOf(schedule.rule), now)} です。`,
          '成功するまでは、同じ知らせを繰り返しません。',
          `${footnoteSeparator}kurumi schedule show ${schedule.id}`,
        ].join('\n'),
        idempotencyKey: `check-failed:${occurrence.id}`,
        state: 'pending',
      })
      .onConflictDoNothing()
    return true
  })

/** 確認の間に止められた・消された・変えられた回を起こさないよう、回が checking のままのときだけ書く */
export const finishCheck = (occurrenceId: number, verdict: CheckVerdict, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* checkingRow(tx, occurrenceId)
        if (!row) return undefined
        const { occurrence, schedule } = row
        const failure = verdict.kind === 'failed' ? verdict.failure : null
        const outcome =
          verdict.kind === 'wake'
            ? yield* decide(tx, schedule, occurrence.scheduledAt.getTime(), now, false)
            : verdict.kind === 'quiet'
              ? 'quiet'
              : 'check-failed'
        const written = yield* tx
          .update(occurrences)
          .set({
            outcome,
            checkResult: verdict.kind,
            checkNote: verdict.kind === 'wake' ? (verdict.note ?? null) : null,
            checkFailure: failure === null ? null : failureText(failure),
          })
          .where(and(eq(occurrences.id, occurrenceId), eq(occurrences.outcome, 'checking')))
          .returning({ id: occurrences.id })
        if (written.length === 0) return undefined
        if (verdict.kind !== 'failed' && verdict.state !== undefined)
          yield* tx
            .update(schedules)
            .set({ checkState: verdict.state })
            .where(eq(schedules.id, schedule.id))
        const target =
          outcome === 'woke' ? yield* deliverWake(tx, schedule, occurrenceId, now) : undefined
        if (outcome === 'late') yield* noticeLate(tx, schedule, occurrence, schedule.nextAt, now)
        const told =
          failure !== null && (yield* noticeFirstFailure(tx, schedule, occurrence, failure, now))
        yield* endIfFinished(tx, schedule.id)
        return { target, outbound: told || outcome === 'late' }
      }),
    )
  })

/**
 * `owned` に無い checking の回は、誰も書き終えないまま残った回として片付ける。
 * 始めた印のある回は外への要求が出たか分からないので、流し直さずに interrupted で失敗にする。
 * 上限を過ぎた始めていない回は、見回りがそれを動いている前の回と数えて次の回を overlap にしないよう、ここで late にする。
 */
export const recoverChecks = (now: number, owned: ReadonlySet<number>) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select({ id: occurrences.id, startedAt: occurrences.checkStartedAt })
      .from(occurrences)
      .where(eq(occurrences.outcome, 'checking'))
      .orderBy(occurrences.scheduledAt, occurrences.id)
    const queued: number[] = []
    let outbound = false
    for (const { id, startedAt } of rows.filter((row) => !owned.has(row.id)))
      if (startedAt === null) {
        const settled = yield* db.transaction((tx) =>
          Effect.gen(function* () {
            const [row] = yield* checkingRow(tx, id, true)
            if (!row) return 'gone'
            // 期限の切れた予定は、見回りが expired の知らせを出して終える
            const expiresAt = row.schedule.expiresAt
            if (expiresAt !== null && expiresAt.getTime() <= now) return 'gone'
            return (yield* lateIfExpired(tx, row.occurrence, row.schedule, now)) ? 'late' : 'queued'
          }),
        )
        if (settled === 'queued') queued.push(id)
        if (settled === 'late') outbound = true
      } else {
        const done = yield* finishCheck(
          id,
          { kind: 'failed', failure: { kind: 'interrupted' } },
          now,
        )
        outbound ||= done?.outbound ?? false
      }
    return { queued, outbound }
  })
