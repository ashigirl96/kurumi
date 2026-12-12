import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ScheduleRuleInput } from '@kurumi/host-api'
import { Effect, Logger, type Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { type OccurrenceIds, openKurumiDb } from '../db/kurumi-db.ts'
import { makeSchedules, type ScheduleOperations } from './schedules.ts'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

const dailyAt = (hhmm: string): ScheduleRuleInput => {
  const [h, m] = hhmm.split(':').map(Number)
  return { kind: 'cron', expression: `${m} ${h} * * *`, timeZone: 'UTC' }
}

const tempHome = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), 'kurumi-schedules-'))),
  (home) => Effect.sync(() => rmSync(home, { recursive: true, force: true })),
)

const openHost = (home: string, starts: OccurrenceIds[], { ticking = true } = {}) =>
  Effect.gen(function* () {
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => openKurumiDb(home)),
      (d) => Effect.sync(() => d.close()),
    )
    const { operations, loop } = makeSchedules(
      db,
      (ids) => {
        starts.push(ids)
        return ids.runId
      },
      () => false,
    )
    const start = Effect.forkScoped(loop).pipe(Effect.asVoid)
    if (ticking) yield* start
    return { operations, db, start }
  })

const inTestClock = async (
  at: string,
  program: (home: string, starts: OccurrenceIds[]) => Effect.Effect<void, unknown, Scope.Scope>,
) => {
  const warnings: unknown[] = []
  const collect = Logger.make(({ logLevel, message }) => {
    if (logLevel === 'Warn' || logLevel === 'Error') warnings.push(message)
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(at))
      const home = yield* tempHome
      yield* program(home, [])
    }).pipe(Effect.scoped, Effect.provide([TestClock.layer(), Logger.layer([collect])])),
  )
  expect(warnings).toEqual([])
}

const occurrencesOf = (host: { readonly operations: ScheduleOperations }, id: string) =>
  host.operations.getSchedule(id, undefined).pipe(Effect.map((d) => d.occurrences))

test('Host を予定の時刻の前に止めて遅れの上限を過ぎてから起こすと、見送り（late）が 1 つだけ記録されて Run は始まらず、上限の内に起こすと Run が始まる', () =>
  inTestClock('2026-01-01T00:00:00Z', (home, starts) =>
    Effect.gen(function* () {
      const dueAt = Date.parse('2026-01-01T00:00:02Z')
      const once = { kind: 'once', at: '2026-01-01T00:00:02Z' } as const
      const [late, within] = yield* Effect.scoped(
        Effect.gen(function* () {
          const { operations } = yield* openHost(home, starts)
          return yield* Effect.all([
            operations.addSchedule(
              { name: 'late', prompt: 'p', rule: once, maxLatenessMs: 1_000 },
              undefined,
            ),
            operations.addSchedule(
              {
                name: 'within',
                prompt: 'p',
                rule: once,
                maxLatenessMs: hour,
              },
              undefined,
            ),
          ])
        }),
      )
      yield* TestClock.adjust(3_500)
      expect(starts).toEqual([])

      yield* Effect.scoped(
        Effect.gen(function* () {
          const again = yield* openHost(home, starts)
          yield* TestClock.adjust(0)
          expect(yield* occurrencesOf(again, late.id)).toMatchObject([
            { scheduledAt: dueAt, outcome: { _tag: 'skipped', reason: 'late' } },
          ])
          expect(yield* occurrencesOf(again, within.id)).toMatchObject([
            { scheduledAt: dueAt, outcome: { _tag: 'started' } },
          ])
          expect(starts).toHaveLength(1)

          yield* TestClock.adjust(5 * minute)
          expect(yield* occurrencesOf(again, late.id)).toHaveLength(1)
          expect(yield* occurrencesOf(again, within.id)).toHaveLength(1)
          expect(starts).toHaveLength(1)
          for (const id of [late.id, within.id])
            expect((yield* again.operations.getSchedule(id, undefined)).schedule.status).toBe(
              'ended',
            )
        }),
      )
    }),
  ))

test('長く止まっていた Schedule は、過ぎた予定の時刻が何回分あっても、最新の 1 回だけを Occurrence にして Run を 1 つ始める', () =>
  inTestClock('2026-01-01T12:00:00Z', (home, starts) =>
    Effect.gen(function* () {
      const { id } = yield* Effect.scoped(
        Effect.gen(function* () {
          const { operations } = yield* openHost(home, starts)
          return yield* operations.addSchedule(
            {
              name: 'midnight',
              prompt: 'p',
              rule: dailyAt('00:00'),
              maxLatenessMs: 3 * day,
            },
            undefined,
          )
        }),
      )
      yield* TestClock.adjust(10 * day)

      yield* Effect.scoped(
        Effect.gen(function* () {
          const again = yield* openHost(home, starts)
          yield* TestClock.adjust(0)
          expect(yield* occurrencesOf(again, id)).toMatchObject([
            { scheduledAt: Date.parse('2026-01-11T00:00:00Z'), outcome: { _tag: 'started' } },
          ])
          yield* TestClock.adjust(minute)
          expect(yield* occurrencesOf(again, id)).toHaveLength(1)
          expect(starts).toHaveLength(1)
        }),
      )
    }),
  ))

test('登録・規則の変更より前の予定の時刻では Run が始まらず、一時停止の間は Occurrence が書かれず、再開しても止めていた間の時刻は処理されない', () =>
  inTestClock('2026-01-01T12:00:00Z', (home, starts) =>
    Effect.gen(function* () {
      const host = yield* openHost(home, starts)
      const { operations } = host
      const once = { kind: 'once', at: '2026-01-01T12:00:02Z' } as const
      const earlier = yield* operations.addSchedule(
        {
          name: 'earlier today',
          prompt: 'p',
          rule: dailyAt('11:57'),
          maxLatenessMs: day,
        },
        undefined,
      )
      const paused = yield* operations.addSchedule(
        {
          name: 'paused',
          prompt: 'p',
          rule: once,
          maxLatenessMs: day,
        },
        undefined,
      )
      const active = yield* operations.addSchedule(
        {
          name: 'active',
          prompt: 'p',
          rule: once,
          maxLatenessMs: day,
        },
        undefined,
      )
      yield* operations.pauseSchedule(paused.id, undefined)

      yield* TestClock.adjust(3_000)
      expect(yield* occurrencesOf(host, earlier.id)).toEqual([])
      expect(yield* occurrencesOf(host, paused.id)).toEqual([])
      expect(yield* occurrencesOf(host, active.id)).toMatchObject([
        { scheduledAt: Date.parse('2026-01-01T12:00:02Z'), outcome: { _tag: 'started' } },
      ])
      expect(starts).toHaveLength(1)

      expect((yield* operations.resumeSchedule(paused.id, undefined)).status).toBe('ended')
      yield* TestClock.adjust(minute)
      expect(yield* occurrencesOf(host, paused.id)).toEqual([])
      expect(starts).toHaveLength(1)

      yield* TestClock.adjust(day)
      expect(yield* occurrencesOf(host, earlier.id)).toMatchObject([
        { scheduledAt: Date.parse('2026-01-02T11:57:00Z'), outcome: { _tag: 'started' } },
      ])
    }),
  ))

test('規則を変えると、変える前から数えて過ぎていた予定の時刻では Run が始まらない。名前だけの変更や、変えていない Schedule は、過ぎた時刻の分を処理する', () =>
  inTestClock('2026-01-01T12:00:00Z', (home, starts) =>
    Effect.gen(function* () {
      const [untouched, renamed, changed] = yield* Effect.scoped(
        Effect.gen(function* () {
          const { operations } = yield* openHost(home, starts)
          const add = (name: string) =>
            operations.addSchedule(
              {
                name,
                prompt: 'p',
                rule: dailyAt('11:57'),
                maxLatenessMs: 10 * day,
              },
              undefined,
            )
          return yield* Effect.all([add('untouched'), add('renamed'), add('changed')])
        }),
      )
      yield* TestClock.adjust(2 * day)

      yield* Effect.scoped(
        Effect.gen(function* () {
          const again = yield* openHost(home, starts, { ticking: false })
          yield* again.operations.setSchedule(renamed.id, { name: 'renamed again' }, undefined)
          yield* again.operations.setSchedule(changed.id, { rule: dailyAt('11:58') }, undefined)
          yield* again.start
          yield* TestClock.adjust(0)

          const due = Date.parse('2026-01-03T11:57:00Z')
          for (const id of [untouched.id, renamed.id])
            expect(yield* occurrencesOf(again, id)).toMatchObject([
              { scheduledAt: due, outcome: { _tag: 'started' } },
            ])
          expect(yield* occurrencesOf(again, changed.id)).toEqual([])
          expect(starts).toHaveLength(2)

          yield* TestClock.adjust(day)
          expect(yield* occurrencesOf(again, changed.id)).toMatchObject([
            { scheduledAt: Date.parse('2026-01-04T11:58:00Z'), outcome: { _tag: 'started' } },
          ])
        }),
      )
    }),
  ))

test('同じ Schedule の前の Occurrence の Run がまだ動いているときに過ぎた予定の時刻は、見送り（previousRunning）として記録され、新しい順に並び、Run が終わると次の時刻は Run になる', () =>
  inTestClock('2026-01-01T12:00:00Z', (home, starts) =>
    Effect.gen(function* () {
      const host = yield* openHost(home, starts)
      const { id } = yield* host.operations.addSchedule(
        {
          name: 'busy',
          prompt: 'p',
          rule: dailyAt('11:57'),
          maxLatenessMs: day,
        },
        undefined,
      )

      yield* TestClock.adjust(day)
      expect(yield* occurrencesOf(host, id)).toMatchObject([
        { scheduledAt: Date.parse('2026-01-02T11:57:00Z'), outcome: { _tag: 'started' } },
      ])
      yield* TestClock.adjust(day)
      expect(yield* occurrencesOf(host, id)).toMatchObject([
        {
          scheduledAt: Date.parse('2026-01-03T11:57:00Z'),
          outcome: { _tag: 'skipped', reason: 'previousRunning' },
        },
        { scheduledAt: Date.parse('2026-01-02T11:57:00Z'), outcome: { _tag: 'started' } },
      ])
      expect(starts).toHaveLength(1)

      host.db.finishRun({
        runId: starts[0]!.runId,
        status: { _tag: 'succeeded' },
        finishedAt: Date.parse('2026-01-03T12:00:00Z'),
        lastUuid: null,
        detail: { events: [], toolCalls: [] },
        unread: new Set(),
      })
      yield* TestClock.adjust(day)
      expect((yield* occurrencesOf(host, id))[0]).toMatchObject({
        scheduledAt: Date.parse('2026-01-04T11:57:00Z'),
        outcome: { _tag: 'started' },
      })
      expect(starts).toHaveLength(2)
    }),
  ))
