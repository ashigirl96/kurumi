import {
  type AgentNotFound,
  type Schedule,
  type ScheduleDetail,
  ScheduleNotFound,
  ScheduleRejected,
  type ScheduleRuleInput,
} from '@kurumi/host-api'
import { Cause, Clock, Duration, Effect, Latch } from 'effect'

import { agentIdOf } from '../agents.ts'
import { type KurumiDb, newId, type OccurrenceIds, type StoredSchedule } from '../db/kurumi-db.ts'
import { occurrenceInput } from './decision.ts'
import { defaultMaxLatenessMs, hostTimeZone, nextTimes, validateRule } from './rule.ts'

/**
 * どの操作も最後の引数 `agentId` で Agent の id を受ける。登録では Schedule が属する Agent（`undefined` は Default Agent）、
 * それ以外では、その Agent の Schedule だけに効かせる絞り込み（`undefined` は絞らない）。ほかの Agent の Schedule の id は無いものとして答える
 */
export type ScheduleOperations = {
  readonly listSchedules: (agentId: string | undefined) => Effect.Effect<readonly Schedule[]>
  readonly addSchedule: (
    input: {
      readonly name: string
      readonly prompt: string
      readonly rule: ScheduleRuleInput
      readonly maxLatenessMs?: number | undefined
    },
    agentId: string | undefined,
  ) => Effect.Effect<Schedule, ScheduleRejected>
  readonly getSchedule: (
    id: string,
    agentId: string | undefined,
  ) => Effect.Effect<ScheduleDetail, ScheduleNotFound>
  readonly setSchedule: (
    id: string,
    patch: {
      readonly name?: string | undefined
      readonly prompt?: string | undefined
      readonly rule?: ScheduleRuleInput | undefined
      readonly maxLatenessMs?: number | undefined
    },
    agentId: string | undefined,
  ) => Effect.Effect<Schedule, ScheduleRejected | ScheduleNotFound>
  readonly pauseSchedule: (
    id: string,
    agentId: string | undefined,
  ) => Effect.Effect<Schedule, ScheduleNotFound>
  readonly resumeSchedule: (
    id: string,
    agentId: string | undefined,
  ) => Effect.Effect<Schedule, ScheduleNotFound>
  readonly removeSchedule: (
    id: string,
    agentId: string | undefined,
  ) => Effect.Effect<void, ScheduleNotFound>
}

/** Host API の入口。Agent は名前で指す。登録で省くと Default Agent、一覧で省くとすべての Agent */
export type HostScheduleOperations = {
  readonly listSchedulesOfAgent: (
    agent?: string,
  ) => Effect.Effect<readonly Schedule[], AgentNotFound>
  readonly addScheduleToAgent: (
    input: Parameters<ScheduleOperations['addSchedule']>[0],
    agent?: string,
  ) => Effect.Effect<Schedule, ScheduleRejected | AgentNotFound>
}

/** Schedule の登録・変更・再開で起きなくても、時計の飛びや取りこぼしを拾うために、これより長くは寝ない */
const maxSleep = Duration.toMillis(Duration.minutes(1))

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const nextTimesShown = 3

const toSchedule = (s: StoredSchedule, now: number): Schedule => {
  const ended = s.rule.kind === 'once' && (Date.parse(s.rule.at) <= s.since || s.occurred)
  const status = s.paused ? 'paused' : ended ? 'ended' : 'active'
  return {
    id: s.id,
    name: s.name,
    agent: s.agent,
    prompt: s.prompt,
    rule: s.rule,
    maxLatenessMs: s.maxLatenessMs,
    status,
    next: status === 'active' ? nextTimes(s.rule, now, nextTimesShown) : [],
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  }
}

const checkedLateness = (ms: number) =>
  Number.isInteger(ms) && ms > 0
    ? Effect.succeed(ms)
    : Effect.fail(
        new ScheduleRejected({
          message: 'the maximum lateness must be a positive integer of milliseconds',
        }),
      )

const checkedRule = (input: ScheduleRuleInput, now: number) => {
  const checked = validateRule(input, now, hostTimeZone())
  return checked.ok
    ? Effect.succeed(checked.rule)
    : Effect.fail(new ScheduleRejected({ message: checked.reason }))
}

const makeFailureLog = () => {
  const reported = new Map<string, string>()
  return {
    shouldReport: (scheduleId: string, message: string) => {
      if (reported.get(scheduleId) === message) return false
      reported.set(scheduleId, message)
      return true
    },
    succeeded: (scheduleId: string) => void reported.delete(scheduleId),
  }
}

export const makeSchedules = (
  db: KurumiDb,
  startRecordedRun: (ids: OccurrenceIds, input: string) => string,
  hostStopping: () => boolean,
) => {
  const findSchedule = (
    id: string,
    agentId: string | undefined,
  ): Effect.Effect<StoredSchedule, ScheduleNotFound> => {
    const stored = db.schedule(id)
    return stored && (agentId === undefined || stored.agentId === agentId)
      ? Effect.succeed(stored)
      : Effect.fail(new ScheduleNotFound({ id }))
  }
  const savedSchedule = (id: string, now: number) => toSchedule(db.schedule(id)!, now)
  const wake = Latch.makeUnsafe(false)
  const poke = Effect.sync(() => void wake.openUnsafe())
  const failures = makeFailureLog()
  const reportFailure = (key: string, message: string) =>
    failures.shouldReport(key, message)
      ? Effect.logWarning(`could not process schedule ${key}: ${message}`)
      : Effect.void
  const sweep = (id: string, now: number) =>
    Effect.try({
      try: () => {
        if (hostStopping()) return undefined
        const ids: OccurrenceIds = {
          occurrenceId: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
          sessionId: crypto.randomUUID(),
          runId: newId(),
        }
        const swept = db.sweepSchedule(id, now, ids)
        return swept?.decision._tag === 'start'
          ? startRecordedRun(
              ids,
              occurrenceInput(swept.schedule, swept.decision.scheduledAt, hostTimeZone()),
            )
          : undefined
      },
      catch: messageOf,
    }).pipe(
      Effect.tap(() => Effect.sync(() => failures.succeeded(id))),
      Effect.flatMap((runId) =>
        runId === undefined ? Effect.void : Effect.logInfo(`run ${runId} started`),
      ),
      Effect.catch((message) => reportFailure(id, message)),
    )
  const tick = Effect.gen(function* () {
    wake.closeUnsafe()
    // 次の予定を処理と同じ時刻から数え、周の途中で来た予定はすぐ次の周で拾う
    const now = yield* Clock.currentTimeMillis
    const listed = yield* Effect.try({ try: () => db.schedules(), catch: messageOf })
    for (const s of listed) yield* sweep(s.id, now)
    yield* Effect.sync(() => failures.succeeded('*'))
    return Math.max(
      1,
      Math.min(
        maxSleep,
        ...listed.flatMap((s) => toSchedule(s, now).next.slice(0, 1)).map((t) => t - now),
      ),
    )
  }).pipe(
    Effect.catchCause((cause) => reportFailure('*', Cause.pretty(cause)).pipe(Effect.as(maxSleep))),
  )

  const operations: ScheduleOperations = {
    listSchedules: (agentId) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        return db
          .schedules()
          .filter((s) => agentId === undefined || s.agentId === agentId)
          .map((s) => toSchedule(s, now))
      }),

    addSchedule: ({ name, prompt, rule: input, maxLatenessMs }, agentId) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const rule = yield* checkedRule(input, now)
        const lateness = yield* checkedLateness(maxLatenessMs ?? defaultMaxLatenessMs(rule))
        const id = newId()
        db.insertSchedule({
          id,
          agentId: agentId ?? db.defaultAgentId(),
          name,
          prompt,
          rule,
          maxLatenessMs: lateness,
          paused: false,
          since: now,
          createdAt: now,
          updatedAt: now,
        })
        yield* poke
        return savedSchedule(id, now)
      }),

    getSchedule: (id, agentId) =>
      Effect.gen(function* () {
        const s = yield* findSchedule(id, agentId)
        const now = yield* Clock.currentTimeMillis
        return { schedule: toSchedule(s, now), occurrences: db.occurrencesOf(id) }
      }),

    setSchedule: (id, patch, agentId) =>
      Effect.gen(function* () {
        const current = yield* findSchedule(id, agentId)
        const now = yield* Clock.currentTimeMillis
        const rule = patch.rule === undefined ? current.rule : yield* checkedRule(patch.rule, now)
        const maxLatenessMs =
          patch.maxLatenessMs === undefined
            ? current.maxLatenessMs
            : yield* checkedLateness(patch.maxLatenessMs)
        db.updateSchedule({
          id,
          name: patch.name ?? current.name,
          prompt: patch.prompt ?? current.prompt,
          rule,
          maxLatenessMs,
          paused: current.paused,
          since: JSON.stringify(rule) === JSON.stringify(current.rule) ? current.since : now,
          updatedAt: now,
        })
        yield* poke
        return savedSchedule(id, now)
      }),

    pauseSchedule: (id, agentId) =>
      Effect.gen(function* () {
        const current = yield* findSchedule(id, agentId)
        const now = yield* Clock.currentTimeMillis
        if (!current.paused) db.updateSchedule({ ...current, paused: true, updatedAt: now })
        return savedSchedule(id, now)
      }),

    resumeSchedule: (id, agentId) =>
      Effect.gen(function* () {
        const current = yield* findSchedule(id, agentId)
        const now = yield* Clock.currentTimeMillis
        if (current.paused)
          db.updateSchedule({ ...current, paused: false, since: now, updatedAt: now })
        yield* poke
        return savedSchedule(id, now)
      }),

    removeSchedule: (id, agentId) =>
      findSchedule(id, agentId).pipe(Effect.map(() => void db.deleteSchedule(id))),
  }
  const hostOperations: HostScheduleOperations = {
    listSchedulesOfAgent: (agent) =>
      (agent === undefined ? Effect.succeed(undefined) : agentIdOf(db, agent)).pipe(
        Effect.flatMap(operations.listSchedules),
      ),
    addScheduleToAgent: (input, agent) =>
      agentIdOf(db, agent).pipe(Effect.flatMap((id) => operations.addSchedule(input, id))),
  }
  const loop = tick.pipe(
    Effect.flatMap((ms) => Effect.race(Effect.sleep(Duration.millis(ms)), wake.await)),
    Effect.forever,
  )
  return { operations, hostOperations, loop }
}
