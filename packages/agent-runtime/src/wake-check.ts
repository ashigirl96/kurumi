import { type SQL, and, desc, eq, inArray, isNotNull, lt } from 'drizzle-orm'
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

type OccurrenceRow = typeof occurrences.$inferSelect
type CheckingRow = { readonly occurrence: OccurrenceRow; readonly schedule: ScheduleRow }

const checkingRows = (tx: Transaction, where: SQL) =>
  tx
    .select({ occurrence: occurrences, schedule: schedules })
    .from(occurrences)
    .innerJoin(schedules, eq(schedules.id, occurrences.scheduleId))
    .where(and(eq(occurrences.outcome, 'checking'), where))
    .orderBy(occurrences.scheduledAt, occurrences.id)

// Host は Kurumi Home ごとに 1 つなので、owned に無い checking の回は誰も書き終えない
const settlementOf = ({ occurrence, schedule }: CheckingRow, now: number, owned: boolean) => {
  if (occurrence.checkStartedAt !== null) return owned ? 'running' : 'interrupted'
  if (schedule.expiresAt !== null && schedule.expiresAt.getTime() <= now) return 'expiring'
  if (now - occurrence.scheduledAt.getTime() > schedule.lateLimitMs) return 'late'
  return owned ? 'waiting' : 'orphaned'
}

const settle = (tx: Transaction, row: CheckingRow, now: number, owned: boolean) =>
  Effect.gen(function* () {
    const settlement = settlementOf(row, now, owned)
    const { occurrence, schedule } = row
    if (settlement === 'late') {
      yield* tx
        .update(occurrences)
        .set({ outcome: 'late' })
        .where(eq(occurrences.id, occurrence.id))
      yield* endIfFinished(tx, schedule.id)
      yield* noticeLate(tx, schedule, occurrence, schedule.nextAt, now)
      return { settlement, outbound: true }
    }
    if (settlement === 'interrupted') {
      const done = yield* finishIn(
        tx,
        row,
        { kind: 'failed', failure: { kind: 'interrupted' } },
        now,
      )
      return { settlement, outbound: done?.outbound ?? false }
    }
    return { settlement, outbound: false }
  })

export const settleChecks = (
  tx: Transaction,
  scheduleId: number,
  now: number,
  owned: ReadonlySet<number>,
) =>
  Effect.gen(function* () {
    const rows = yield* checkingRows(tx, eq(occurrences.scheduleId, scheduleId))
    const queued: number[] = []
    let outbound = false
    for (const row of rows) {
      const settled = yield* settle(tx, row, now, owned.has(row.occurrence.id))
      if (settled.settlement === 'orphaned') queued.push(row.occurrence.id)
      outbound ||= settled.outbound
    }
    return { queued, outbound }
  })

/** 外への要求を出した確認を流し直さないよう、始めた印は Connector Sandbox を起こす前に書く */
export const startCheck = (occurrenceId: number, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* checkingRows(tx, eq(occurrences.id, occurrenceId))
        if (!row) return undefined
        const { settlement } = yield* settle(tx, row, now, true)
        if (settlement === 'late') return 'late' as const
        if (settlement !== 'waiting') return undefined
        const { occurrence, schedule } = row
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
  occurrence: OccurrenceRow,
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
        const [row] = yield* checkingRows(tx, eq(occurrences.id, occurrenceId))
        return row && (yield* finishIn(tx, row, verdict, now))
      }),
    )
  })

const finishIn = (tx: Transaction, row: CheckingRow, verdict: CheckVerdict, now: number) =>
  Effect.gen(function* () {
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
      .where(and(eq(occurrences.id, occurrence.id), eq(occurrences.outcome, 'checking')))
      .returning({ id: occurrences.id })
    if (written.length === 0) return undefined
    if (verdict.kind !== 'failed' && verdict.state !== undefined)
      yield* tx
        .update(schedules)
        .set({ checkState: verdict.state })
        .where(eq(schedules.id, schedule.id))
    const target =
      outcome === 'woke' ? yield* deliverWake(tx, schedule, occurrence.id, now) : undefined
    if (outcome === 'late') yield* noticeLate(tx, schedule, occurrence, schedule.nextAt, now)
    const told =
      failure !== null && (yield* noticeFirstFailure(tx, schedule, occurrence, failure, now))
    yield* endIfFinished(tx, schedule.id)
    return { target, outbound: told || outcome === 'late' }
  })
