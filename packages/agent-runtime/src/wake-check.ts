import { and, desc, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm'
import { Effect } from 'effect'

import { type CheckJob, type CheckVerdict, failureText } from './check-verdict.ts'
import { type ScheduleRow, ensureActiveSession } from './schedule-store.ts'
import { decide, deliverWake } from './schedule-sweep.ts'
import { occurrences, outboundMessages, schedules } from './schema.ts'
import { AgentRuntimeDb, type Transaction } from './store.ts'

const headLength = 40

/** 確認が終わった予定は、ここで初めて終える。確認のある予定は、掃き出しでは最後の回でも終えない */
const endIfFinished = (tx: Transaction, scheduleId: number) =>
  tx
    .update(schedules)
    .set({ state: 'ended', endReason: 'done' })
    .where(
      and(eq(schedules.id, scheduleId), eq(schedules.state, 'active'), isNull(schedules.nextAt)),
    )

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

/**
 * 確認を始める。始めた印は Connector Sandbox を起こす前に書く。外への要求が 1 つでも出た確認は必ず印を持ち、
 * 印のある確認は流し直さないので、1 つの回の書き込みは多くても 1 回になる。順番を待つ間に遅れの上限を過ぎた回は、流さずに late にする
 */
export const startCheck = (occurrenceId: number, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* checkingRow(tx, occurrenceId, true)
        if (!row) return undefined
        const { occurrence, schedule } = row
        if (now - occurrence.scheduledAt.getTime() > schedule.lateLimitMs) {
          yield* tx
            .update(occurrences)
            .set({ outcome: 'late' })
            .where(eq(occurrences.id, occurrenceId))
          yield* endIfFinished(tx, schedule.id)
          return undefined
        }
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
          },
        } satisfies CheckJob
      }),
    )
  })

/** 成功の後の最初の失敗だけ、届け先の会話に知らせる。続く失敗は黙る。文には失敗の種類だけを入れ、本文の投げた文は入れない */
const noticeFirstFailure = (
  tx: Transaction,
  schedule: ScheduleRow,
  occurrence: typeof occurrences.$inferSelect,
  failure: string,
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
    const first = schedule.request.split('\n')[0]!
    const head = first.length > headLength ? `${first.slice(0, headLength)}…` : first
    yield* tx
      .insert(outboundMessages)
      .values({
        sessionId: session.id,
        turnId: null,
        kind: 'notice',
        body: `予定 ${schedule.id}「${head}」の起こす前の確認が失敗したので、起こしませんでした（${failure}）。成功するまでは、同じ知らせを繰り返しません。理由は \`kurumi schedule show ${schedule.id}\` で見られます。`,
        idempotencyKey: `check-failed:${occurrence.id}`,
        state: 'pending',
      })
      .onConflictDoNothing()
    return true
  })

/**
 * 確認の結果を書く。回が checking のままのときだけ書くので、止められた・消された・変えられた回、すでに終わった回は何もしない。
 * 起こすなら、遅れと利用許可を、起こす行を書く transaction の中で見直す
 */
export const finishCheck = (occurrenceId: number, verdict: CheckVerdict, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [row] = yield* checkingRow(tx, occurrenceId)
        if (!row) return undefined
        const { occurrence, schedule } = row
        const failure = verdict.kind === 'failed' ? failureText(verdict.failure) : null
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
            checkFailure: failure,
          })
          .where(and(eq(occurrences.id, occurrenceId), eq(occurrences.outcome, 'checking')))
          .returning({ id: occurrences.id })
        if (written.length === 0) return undefined
        const target =
          outcome === 'woke' ? yield* deliverWake(tx, schedule, occurrenceId, now) : undefined
        const told =
          failure !== null && (yield* noticeFirstFailure(tx, schedule, occurrence, failure))
        yield* endIfFinished(tx, schedule.id)
        return { target, outbound: told }
      }),
    )
  })

/**
 * 起動のたびに、前の Host が残した checking の回を片付ける。始めた印のある回は、外への要求が出たか分からないので、流し直さずに interrupted で失敗にする。
 * 印の無い回は、流す回として返す
 */
export const recoverChecks = (now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select({ id: occurrences.id, startedAt: occurrences.checkStartedAt })
      .from(occurrences)
      .where(eq(occurrences.outcome, 'checking'))
      .orderBy(occurrences.scheduledAt, occurrences.id)
    const queued: number[] = []
    let outbound = false
    for (const { id, startedAt } of rows)
      if (startedAt === null) queued.push(id)
      else {
        const done = yield* finishCheck(
          id,
          { kind: 'failed', failure: { kind: 'interrupted' } },
          now,
        )
        outbound ||= done?.outbound ?? false
      }
    return { queued, outbound }
  })
