import { and, eq, lte, ne, or } from 'drizzle-orm'
import { Effect } from 'effect'

import type { CheckJob, CheckVerdict } from './check-verdict.ts'
import { logFailureOnChange } from './failure-log.ts'
import { decide, deliverWake, noticeLate } from './occurrence-outcome.ts'
import { next } from './schedule-rule.ts'
import { type SessionTarget, refreshCards, afterScheduleChange } from './schedule-store.ts'
import { occurrences, scheduleNotices, schedules } from './schema.ts'
import { AgentRuntimeDb } from './store.ts'
import { finishCheck, settleChecks, startCheck } from './wake-check.ts'

type Outcome = (typeof occurrences.$inferInsert)['outcome']

const batch = 500

const sweepOne = (id: number, now: number, owned: ReadonlySet<number>) =>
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
        const settled = yield* settleChecks(tx, id, now, owned)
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
          checks: [...settled.queued, ...(occurrence && checking ? [occurrence.id] : [])],
          outbound: missedAll || settled.outbound,
        }
      }),
    )
  })

/** 1 件の失敗でほかの予定まで巻き戻さないよう、期限の来た予定を 1 件ずつ別の transaction で処理する */
export const sweepSchedules = (now: number, owned: ReadonlySet<number>) =>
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
      const swept = yield* sweepOne(id, now, owned).pipe(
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

export type PatrolDeps = {
  readonly now: () => number
  readonly runCheck: ((job: CheckJob) => Promise<CheckVerdict>) | undefined
  readonly withCheckSlot: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly kick: (target: SessionTarget) => Effect.Effect<void>
  readonly kickUnassigned: Effect.Effect<void>
  readonly scheduleNotice: (agent: string) => Effect.Effect<void>
  readonly notifyOutbound: Effect.Effect<void>
}

const unrunCheck: CheckVerdict = { kind: 'failed', failure: { kind: 'sandbox-failed' } }

const runOneCheck = (deps: PatrolDeps, occurrenceId: number) =>
  Effect.gen(function* () {
    const job = yield* startCheck(occurrenceId, deps.now())
    if (job === 'late') yield* deps.notifyOutbound
    if (job === 'late' || !job) return
    const verdict = yield* Effect.tryPromise(async () => deps.runCheck?.(job) ?? unrunCheck).pipe(
      Effect.catch((error) =>
        Effect.logError(`wake check of occurrence ${occurrenceId} threw`, error).pipe(
          Effect.as(unrunCheck),
        ),
      ),
    )
    const done = yield* finishCheck(occurrenceId, verdict, deps.now())
    if (done?.target) yield* deps.kick(done.target)
    if (done?.outbound) yield* deps.notifyOutbound
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError(`wake check of occurrence ${occurrenceId} failed`, cause),
    ),
  )

export const makeSchedulePatrol = (deps: PatrolDeps) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const ownedChecks = new Set<number>()
    // 確認は外への要求を待つので、見回りを止めないよう別の fiber で流す
    const queueChecks = (occurrenceIds: readonly number[]) =>
      Effect.forEach(
        occurrenceIds,
        (id) =>
          Effect.sync(() => void ownedChecks.add(id)).pipe(
            Effect.andThen(
              deps
                .withCheckSlot(runOneCheck(deps, id))
                .pipe(
                  Effect.ensuring(Effect.sync(() => void ownedChecks.delete(id))),
                  Effect.forkIn(scope),
                ),
            ),
          ),
        { discard: true },
      )
    // 1 件の失敗でほかの予定まで巻き戻さないよう、予定ごとに別の transaction で片付ける
    const settleAll = Effect.gen(function* () {
      const db = yield* AgentRuntimeDb
      const now = deps.now()
      const checking = yield* db
        .selectDistinct({ id: occurrences.scheduleId })
        .from(occurrences)
        .where(eq(occurrences.outcome, 'checking'))
        .orderBy(occurrences.scheduleId)
      for (const { id } of checking) {
        const settled = yield* db
          .transaction((tx) => settleChecks(tx, id, now, ownedChecks))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logError(`schedule ${id} check settlement failed`, cause).pipe(
                Effect.as(undefined),
              ),
            ),
          )
        if (settled?.outbound) yield* deps.notifyOutbound
        yield* queueChecks(settled?.queued ?? [])
      }
    }).pipe(logFailureOnChange('wake check recovery failed'))
    const checkSchedules = Effect.gen(function* () {
      const swept = yield* sweepSchedules(deps.now(), ownedChecks)
      for (const target of swept.targets) yield* deps.kick(target)
      for (const agent of swept.noticeAgents) yield* deps.scheduleNotice(agent)
      if (swept.outbound) yield* deps.notifyOutbound
      yield* queueChecks(swept.checks)
      // 見回りの commit の後で落ちた分と、予定の回の枠を待っていた分を拾う。
      yield* deps.kickUnassigned
    }).pipe(logFailureOnChange('schedule sweep failed'))
    return { patrol: settleAll.pipe(Effect.andThen(checkSchedules)) }
  })
