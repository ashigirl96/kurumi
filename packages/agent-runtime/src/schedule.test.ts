import { afterEach, describe, expect, test } from 'bun:test'

import { asc } from 'drizzle-orm'
import { Effect } from 'effect'
import { Statement } from 'effect/sql'

import { Runtime } from './runtime.ts'
import { type ScheduleRule, validate } from './schedule-rule.ts'
import {
  ScheduleRefused,
  listOccurrences,
  registerSchedule,
  setSchedule,
} from './schedule-store.ts'
import { sweepSchedules } from './schedule-sweep.ts'
import { type ConversationId, inboundMessages, occurrences, schedules } from './schema.ts'
import { readHistory } from './search.ts'
import { AgentRuntimeDb, ensureParent, ensureThread, setAccess } from './store.ts'
import {
  allConversations,
  allInbound,
  allOutboundPosts,
  allOutbound,
  allSessions,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  onSharedDb,
  parked,
  pauseStatement,
  run,
  say,
  seedInbound,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const minute = 60_000
const at = (time: string) => Date.parse(`2026-12-04T${time}Z`)
const registrant = { id: 'user', name: '利用者', isUser: true } as const

const clockOf = (start: number) => {
  const clock = { ms: start }
  return { clock, schedule: { now: () => clock.ms, interval: '20 millis' } as const }
}

const cronRule = (expression: string, now: number): ScheduleRule => {
  const result = validate({ kind: 'cron', expression }, now, 'Asia/Tokyo')
  if (!result.ok) throw new Error(result.reason)
  return result.rule
}

const register = (
  now: number,
  expression = '* * * * *',
  request = '今日の予定をまとめて',
  room = 'c1',
  delivery?: 'here' | 'new-post',
) => registerRule(cronRule(expression, now), now, request, room, delivery)

const registerRule = (
  rule: ScheduleRule,
  now: number,
  request = '今日の予定をまとめて',
  room = 'c1',
  delivery?: 'here' | 'new-post',
) =>
  Effect.gen(function* () {
    const parent = yield* ensureParent({
      channel: 'chat',
      agent: 'test-agent',
      room,
      kind: 'dm',
      name: '利用者',
    })
    const { schedule } = yield* registerSchedule(
      {
        agent: 'test-agent',
        conversationId: parent.id,
        request,
        rule,
        registrant,
        delivery,
      },
      now,
    )
    return schedule
  })

const allOccurrences = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(occurrences).orderBy(asc(occurrences.scheduledAt))
})
const outcomes = Effect.map(allOccurrences, (rows) => rows.map((r) => r.outcome))
const occurrencesAre = (expected: readonly string[]) =>
  Effect.map(
    outcomes,
    (rows) => rows.length === expected.length && rows.every((o, i) => o === expected[i]),
  )

describe('予定の回が届け先の会話でエージェントを起こす', () => {
  test('毎分の予定が毎分ターンを起こし、返事が同じ Session に続く', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('まとめました'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms)
        clock.ms = at('00:01:00')
        yield* eventually('first turn', turnsEnded(1))
        clock.ms = at('00:02:00')
        yield* eventually('second turn', turnsEnded(2))
        expect(yield* outcomes).toEqual(['woke', 'woke'])
        const rows = yield* allInbound
        expect(
          rows.map((r) => [r.platformMessageId, r.sender, r.fromUser, r.body, r.outcome]),
        ).toEqual([
          ['occurrence:1', 'user', true, '今日の予定をまとめて', 'answered'],
          ['occurrence:2', 'user', true, '今日の予定をまとめて', 'answered'],
        ])
        expect(yield* allSessions).toHaveLength(1)
        const db = yield* AgentRuntimeDb
        const [row] = yield* db.select().from(schedules)
        expect(row?.nextAt?.toISOString()).toBe('2026-12-04T00:03:00.000Z')
        yield* eventually(
          'both replies delivered',
          Effect.map(
            allOutbound,
            (out) =>
              out.filter((o) => o.kind !== 'schedule' && o.state === 'delivered').length === 2,
          ),
        )
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
    expect(h.delivered.map((m) => m.body)).toEqual(['まとめました', 'まとめました'])
  })

  test('予定の回のターンは、承認を尋ねない会話の無いターンとして登録される', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms)
        clock.ms = at('00:01:00')
        yield* eventually('occurrence turn', turnsEnded(1))
        yield* (yield* Runtime).receive(inbound('生の受信'))
        yield* eventually('live turn', turnsEnded(2))
      }),
    )
    expect(h.gateway.registered.map((g) => g.interactive)).toEqual([false, true])
  })

  test('予定の回のターンの入力に、予定の回であること・予定の時刻・登録した人が入る', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms)
        clock.ms = at('00:01:00')
        yield* eventually('turn', turnsEnded(1))
      }),
    )
    const prompt = JSON.stringify(h.sandbox.received(0))
    expect(prompt).toContain('occurrence')
    expect(prompt).toContain('2026-12-04T09:01:00+09:00')
    expect(prompt).toContain('今日の予定をまとめて')
  })
})

describe('止まっていた間の回', () => {
  test('遅れの上限の中の最新の 1 回だけが流れ、残りは遅れで飛ばしたと記録される', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms).pipe(Effect.provide(db))
        clock.ms = at('00:10:20')
        yield* boot(
          Effect.gen(function* () {
            yield* eventually('turn', turnsEnded(1))
            expect((yield* outcomes).join()).toBe(`${'late,'.repeat(9)}woke`)
            const rows = yield* allOccurrences
            expect(rows.at(-1)?.scheduledAt.toISOString()).toBe('2026-12-04T00:10:00.000Z')
          }),
        )
      }),
    )
    expect(h.sandbox.spawns).toHaveLength(1)
  })

  test('最新の回も遅れの上限を過ぎていれば、何も起こさずに全部を遅れで飛ばす', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms, '0 0 * * *').pipe(Effect.provide(db))
        clock.ms = at('00:00:00') + 3 * 24 * 60 * minute + 20 * 60 * minute
        yield* boot(
          Effect.gen(function* () {
            yield* eventually('all late', occurrencesAre(['late', 'late', 'late', 'late']))
            expect(yield* allTurns).toHaveLength(0)
            expect(yield* allInbound).toHaveLength(0)
          }),
        )
      }),
    )
  })
})

describe('前の回が動いているとき', () => {
  test('答え終える前の回は、前の回が動いていて飛ばしたと記録される', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness((n) => (n === 0 ? parked() : say('はい')), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms)
        clock.ms = at('00:01:00')
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        clock.ms = at('00:02:00')
        yield* eventually('overlap recorded', occurrencesAre(['woke', 'overlap']))
        h.sandbox.gate(0).release('hold')
        yield* eventually('first turn done', turnsEnded(1))
        clock.ms = at('00:03:00')
        yield* eventually('woke again', occurrencesAre(['woke', 'overlap', 'woke']))
        yield* eventually('second turn done', turnsEnded(2))
      }),
    )
  })
})

describe('生の受信と予定の回', () => {
  test('両方が待っていると、生の受信のターンが先で、予定の回は別のターンで答える。再起動の後も両方に答える', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* register(clock.ms)
          yield* sweepSchedules(at('00:01:00'))
          yield* seedInbound({ ...inbound('生の受信'), receivedAt: new Date(at('00:01:00')) })
        }).pipe(Effect.provide(db))
        clock.ms = at('00:01:00')
        yield* boot(eventually('both answered', turnsEnded(2)))
        const rows = yield* allInbound.pipe(Effect.provide(db))
        const live = rows.find((r) => r.body === '生の受信')!
        const scheduled = rows.find((r) => r.occurrenceId !== null)!
        expect([live.outcome, scheduled.outcome]).toEqual(['answered', 'answered'])
        expect(live.turnId).not.toBe(scheduled.turnId)
        expect(live.turnId!).toBeLessThan(scheduled.turnId!)
      }),
    )
  })

  test('予定の回のターンの途中に届いた受信は押し込まれず、次のターンで答えられる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness((n) => (n === 0 ? parked() : say('はい')), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms)
        clock.ms = at('00:01:00')
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        expect(yield* (yield* Runtime).receive(inbound('途中の受信'))).toBe('stored')
        yield* Effect.sleep('200 millis')
        expect(JSON.stringify(h.sandbox.received(0))).not.toContain('途中の受信')
        h.sandbox.gate(0).release('hold')
        yield* eventually('both turns done', turnsEnded(2))
        const live = (yield* allInbound).find((r) => r.body === '途中の受信')!
        const turns = yield* allTurns
        expect(live.outcome).toBe('answered')
        expect(live.turnId).toBe(turns[1]!.id)
      }),
    )
    expect(JSON.stringify(h.sandbox.received(1))).toContain('途中の受信')
  })
})

describe('落ちても同じ回は 1 度だけ流れ、欠けない', () => {
  const settle = Effect.gen(function* () {
    yield* eventually('turn done', turnsEnded(1))
    expect(yield* outcomes).toEqual(['woke'])
    expect(yield* allInbound).toHaveLength(1)
    expect(yield* allTurns).toHaveLength(1)
  })

  test('見回りの transaction の前に落ちても、起こし直した後に 1 度だけ流れる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms).pipe(Effect.provide(db))
        yield* boot(Effect.sleep('100 millis'))
        clock.ms = at('00:01:00')
        yield* boot(settle)
      }),
    )
  })

  test('見回りの transaction の途中で落ちても、全部巻き戻り、起こし直した後に 1 度だけ流れる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    const pause = pauseStatement((sql) => sql.startsWith('insert into "inbound_messages"'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms).pipe(Effect.provide(db))
        yield* boot(
          Effect.gen(function* () {
            pause.arm()
            clock.ms = at('00:01:00')
            yield* Effect.promise(() => pause.reached)
          }),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, pause.transformer))
        const after = yield* Effect.all([allOccurrences, allInbound]).pipe(Effect.provide(db))
        expect(after).toEqual([[], []])
        yield* boot(settle)
      }),
    )
  })

  test('見回りの commit の後、ターンが始まる前に落ちても、起こす行が残り 1 度だけ流れる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    const pause = pauseStatement((sql) => sql.startsWith('insert into "turns"'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms).pipe(Effect.provide(db))
        yield* boot(
          Effect.gen(function* () {
            pause.arm()
            clock.ms = at('00:01:00')
            yield* Effect.promise(() => pause.reached)
          }),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, pause.transformer))
        const [rows, turns] = yield* Effect.all([allInbound, allTurns]).pipe(Effect.provide(db))
        expect(rows.map((r) => r.turnId)).toEqual([null])
        expect(turns).toHaveLength(0)
        yield* boot(settle)
      }),
    )
  })

  test('ターンの途中で落ちたら、その回は中断で閉じ、流し直さずに次の回だけが流れる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness((n) => (n === 0 ? parked() : say('はい')), { schedule })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms).pipe(Effect.provide(db))
        clock.ms = at('00:01:00')
        yield* boot(Effect.promise(() => h.sandbox.gate(0).reached('hold')))
        yield* boot(Effect.sleep('300 millis'))
        const rows = yield* Effect.all([allOccurrences, allInbound, allTurns]).pipe(
          Effect.provide(db),
        )
        expect(rows[0].map((r) => r.outcome)).toEqual(['woke'])
        expect(rows[1].map((r) => r.outcome)).toEqual(['interrupted'])
        expect(rows[2].map((r) => r.state)).toEqual(['interrupted'])
        clock.ms = at('00:02:00')
        yield* boot(
          eventually(
            'next occurrence answered',
            Effect.map(
              allInbound,
              (r) => r.map((m) => m.outcome).join() === 'interrupted,answered',
            ),
          ),
        )
        expect(yield* outcomes.pipe(Effect.provide(db))).toEqual(['woke', 'woke'])
      }),
    )
  })
})

const everyRule = (input: object, now: number): ScheduleRule => {
  const result = validate({ kind: 'every', ...input }, now, 'Asia/Tokyo')
  if (!result.ok) throw new Error(result.reason)
  return result.rule
}

describe('起点からの N 日・N 週の予定', () => {
  const nextAt = Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select().from(schedules)
    return row?.nextAt?.toISOString()
  })

  test('隔週の予定は、Host を起こし直しても起点の週から 2 週ごとにだけ流れる', async () => {
    const start = Date.parse('2026-12-04T00:00:00Z')
    const { clock, schedule } = clockOf(start)
    const h = harness(() => say('はい'), { schedule })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        const rule = everyRule(
          { every: { weeks: 2 }, at: '09:00', anchor: '2026-12-07', timeZone: 'Asia/Tokyo' },
          start,
        )
        yield* registerRule(rule, start).pipe(Effect.provide(db))
        expect(yield* nextAt.pipe(Effect.provide(db))).toBe('2026-12-07T00:00:00.000Z')
        clock.ms = Date.parse('2026-12-07T00:00:10Z')
        yield* boot(eventually('first turn', turnsEnded(1)))
        expect(yield* nextAt.pipe(Effect.provide(db))).toBe('2026-12-21T00:00:00.000Z')
        // 起こし直し。間の月曜（12-14）には流れない
        clock.ms = Date.parse('2026-12-14T00:00:10Z')
        yield* boot(Effect.sleep('150 millis'))
        expect(yield* outcomes.pipe(Effect.provide(db))).toEqual(['woke'])
        clock.ms = Date.parse('2026-12-21T00:00:10Z')
        yield* boot(eventually('second turn', turnsEnded(2)))
        const rows = yield* allOccurrences.pipe(Effect.provide(db))
        expect(rows.map((r) => r.scheduledAt.toISOString())).toEqual([
          '2026-12-07T00:00:00.000Z',
          '2026-12-21T00:00:00.000Z',
        ])
        expect(yield* nextAt.pipe(Effect.provide(db))).toBe('2027-01-04T00:00:00.000Z')
      }),
    )
  })

  test('3 日ごとの予定は、月をまたいでも起点から 3 日ごとに流れる', async () => {
    const start = Date.parse('2026-02-24T00:00:00Z')
    const { clock, schedule } = clockOf(start)
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const rule = everyRule(
          { every: { days: 3 }, at: '09:00', anchor: '2026-01-30', timeZone: 'Asia/Tokyo' },
          start,
        )
        yield* registerRule(rule, start)
        for (const [i, day] of ['2026-02-26', '2026-03-01', '2026-03-04'].entries()) {
          clock.ms = Date.parse(`${day}T00:00:10Z`)
          yield* eventually(`turn ${i + 1}`, turnsEnded(i + 1))
        }
        const rows = yield* allOccurrences
        expect(rows.map((r) => r.scheduledAt.toISOString().slice(0, 10))).toEqual([
          '2026-02-26',
          '2026-03-01',
          '2026-03-04',
        ])
      }),
    )
  })
})

describe('予定の回の枠', () => {
  const rooms = ['r1', 'r2', 'r3']
  const startThree = (h: ReturnType<typeof harness>, clock: { ms: number }) =>
    Effect.gen(function* () {
      for (const room of rooms) yield* register(clock.ms, '* * * * *', '依頼', room)
      clock.ms = at('00:01:00')
      yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
      yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
      yield* Effect.sleep('200 millis')
    })

  test('予定の回のターンが 2 つ動いている間、3 つ目は待ち、生の受信はすぐ始まる。枠が空けば 3 つ目が始まる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness((n) => (n < 4 ? parked() : say('はい')), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* startThree(h, clock)
        expect(h.sandbox.spawns).toHaveLength(2)
        expect(yield* outcomes).toEqual(['woke', 'woke', 'woke'])

        yield* (yield* Runtime).receive(inbound('生の受信', { room: 'live' }))
        yield* Effect.promise(() => h.sandbox.gate(2).reached('hold'))
        expect(h.sandbox.spawns).toHaveLength(3)
        expect(h.sandbox.received(2)).toBeDefined()
        expect(JSON.stringify(h.sandbox.received(2))).toContain('生の受信')

        h.sandbox.gate(0).release('hold')
        yield* Effect.promise(() => h.sandbox.gate(3).reached('hold'))
        expect(JSON.stringify(h.sandbox.received(3))).toContain('occurrence')
        for (const n of [1, 2, 3]) h.sandbox.gate(n).release('hold')
        yield* eventually('all four turns done', turnsEnded(4))
      }),
    )
  })

  test('設定で枠の数を変えると、次の見回りで待っていた回が始まり、枠は全体のターンの枠より 1 つ少ない数で止まる（見回りは試験では 20ms ごと）', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const slots = { value: 1 }
    const h = harness((n) => (n < 4 ? parked() : say('はい')), {
      schedule,
      occurrenceSlots: Effect.sync(() => slots.value),
    })
    await run(
      h,
      Effect.gen(function* () {
        for (const room of rooms) yield* register(clock.ms, '* * * * *', '依頼', room)
        clock.ms = at('00:01:00')
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* Effect.sleep('200 millis')
        expect(h.sandbox.spawns).toHaveLength(1)
        slots.value = 3
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
        yield* Effect.sleep('200 millis')
        expect(h.sandbox.spawns).toHaveLength(2)

        yield* (yield* Runtime).receive(inbound('生の受信', { room: 'live' }))
        yield* Effect.promise(() => h.sandbox.gate(2).reached('hold'))
        expect(JSON.stringify(h.sandbox.received(2))).toContain('生の受信')
        for (const n of [0, 1, 2]) h.sandbox.gate(n).release('hold')
        yield* Effect.promise(() => h.sandbox.gate(3).reached('hold'))
        h.sandbox.gate(3).release('hold')
        yield* eventually('turns done', turnsEnded(4))
      }),
    )
  })
})

describe('listOccurrences', () => {
  test('回ごとの結果と、起こした受信の結果を返す', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const registered = yield* register(clock.ms)
        clock.ms = at('00:01:00')
        yield* eventually('turn', turnsEnded(1))
        const [row] = yield* listOccurrences(registered.id, 10)
        expect(row).toMatchObject({ outcome: 'woke', inboundOutcome: 'answered' })
        expect(row?.scheduledAt.toISOString()).toBe('2026-12-04T00:01:00.000Z')
      }),
    )
  })
})

describe('利用許可', () => {
  test('届け先の会話の利用許可が下がっていれば、予定の回は流れず access と記録される', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const channel = { channel: 'chat', agent: 'test-agent', room: 'C1' }
          yield* setAccess(channel, 'user')
          const parent = yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
          const thread = yield* ensureThread(parent, '111.000', 'user')
          yield* registerSchedule(
            {
              agent: 'test-agent',
              conversationId: thread.id,
              request: '依頼',
              rule: cronRule('* * * * *', clock.ms),
              registrant,
            },
            clock.ms,
          )
          yield* setAccess(channel, undefined)
        }).pipe(Effect.provide(db))
        clock.ms = at('00:01:00')
        yield* boot(eventually('recorded', occurrencesAre(['access'])))
        expect(yield* allInbound.pipe(Effect.provide(db))).toHaveLength(0)
      }),
    )
  })
})

describe('new-post で届ける予定', () => {
  test('回ごとに本流へ根を出し、その配達が記録されると、根の下のスレッドで答える', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('まとめました'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '今日の予定をまとめて', 'c1', 'new-post')
        clock.ms = at('00:01:00')
        yield* eventually('turn', turnsEnded(1))
        clock.ms = at('00:02:00')
        yield* eventually('second turn', turnsEnded(2))
        yield* eventually(
          'replies delivered',
          Effect.map(allOutbound, (out) => out.every((o) => o.state === 'delivered')),
        )
        const conversations = yield* allConversations
        const threads = conversations.filter((c) => c.parentId !== null)
        expect(threads.map((t) => t.threadRoot)).toHaveLength(2)
        expect(new Set(threads.map((t) => t.threadRoot)).size).toBe(2)
        const sessions = yield* allSessions
        expect(sessions.filter((s) => threads.some((t) => t.id === s.conversationId))).toHaveLength(
          2,
        )
        const rows = yield* allInbound
        expect(rows.map((r) => r.outcome)).toEqual(['answered', 'answered'])
        expect(new Set(rows.map((r) => r.conversationId))).toEqual(
          new Set(threads.map((t) => t.id)),
        )
        expect((yield* allTurns).length).toBe(2)
      }),
    )
    const roots = h.delivered.filter((m) => m.threadRoot === undefined)
    const replies = h.delivered.filter((m) => m.threadRoot !== undefined)
    expect(roots.map((m) => [m.kind, m.body])).toEqual([
      ['notice', '今日の予定をまとめて'],
      ['notice', '今日の予定をまとめて'],
    ])
    expect(replies.map((m) => [m.kind, m.body])).toEqual([
      ['final', 'まとめました'],
      ['final', 'まとめました'],
    ])
    expect(replies.map((m) => m.threadRoot)).toEqual(roots.map((m) => `${m.id}.000100`))
  })

  test('threads 型の部屋の本流が届け先なら、here でも本流に根を出してスレッドで答える', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const channel = { channel: 'chat', agent: 'test-agent', room: 'C1' }
        yield* setAccess(channel, 'user')
        const parent = yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
        const { schedule: registered } = yield* registerSchedule(
          {
            agent: 'test-agent',
            conversationId: parent.id,
            request: '依頼',
            rule: cronRule('* * * * *', clock.ms),
            registrant,
          },
          clock.ms,
        )
        expect(registered.delivery).toBe('here')
        clock.ms = at('00:01:00')
        yield* eventually('turn', turnsEnded(1))
        const [row] = yield* allInbound
        const threads = (yield* allConversations).filter((c) => c.parentId === parent.id)
        expect(threads.map((t) => t.id)).toEqual([row!.conversationId])
      }),
    )
    expect(h.delivered.map((m) => [m.threadRoot === undefined, m.kind])).toEqual([
      [true, 'notice'],
      [false, 'final'],
    ])
  })

  test('届け方を切り替えると、次の回から効く。同じ値への切り替えと利用者以外の変更は何も変えない', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const registered = yield* register(clock.ms)
        clock.ms = at('00:01:00')
        yield* eventually('first turn', turnsEnded(1))
        expect(yield* setSchedule(registered.id, registrant, { delivery: 'new-post' })).toBe(true)
        expect(yield* setSchedule(registered.id, registrant, { delivery: 'new-post' })).toBe(false)
        const refused = yield* Effect.flip(
          setSchedule(
            registered.id,
            { id: 'other', name: null, isUser: false },
            { delivery: 'here' },
          ),
        )
        expect(refused).toBeInstanceOf(ScheduleRefused)
        clock.ms = at('00:02:00')
        yield* eventually('second turn', turnsEnded(2))
        const db = yield* AgentRuntimeDb
        const rows = yield* db.select().from(inboundMessages).orderBy(inboundMessages.id)
        const [parent] = (yield* allConversations).filter((c) => c.parentId === null)
        expect(rows[0]!.conversationId).toBe(parent!.id)
        expect(rows[1]!.conversationId).not.toBe(parent!.id)
        expect(yield* setSchedule(registered.id, registrant, { delivery: 'here' })).toBe(true)
        expect(yield* setSchedule(registered.id, registrant, { lateLimitMs: minute })).toBe(true)
        expect(yield* setSchedule(registered.id, registrant, { request: '別の依頼' })).toBe(true)
      }),
    )
  })
})

describe('new-post の根が配達の途中の間', () => {
  test('次の回は、前の回が動いていて飛ばしたと記録され、根が出た後の回は流れる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const gate = Promise.withResolvers<void>()
    const h = harness(() => say('はい'), {
      schedule,
      deliver: (m) =>
        m.kind === 'notice'
          ? Effect.promise(() => gate.promise).pipe(Effect.as([`${m.id}.000100`]))
          : Effect.succeed([`${m.id}.000200`]),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post')
        clock.ms = at('00:01:00')
        yield* eventually(
          'root queued',
          Effect.map(allOutbound, (out) => out.filter((o) => o.kind !== 'schedule').length === 1),
        )
        clock.ms = at('00:02:00')
        yield* eventually('overlap recorded', occurrencesAre(['woke', 'overlap']))
        gate.resolve()
        yield* eventually('first turn done', turnsEnded(1))
        clock.ms = at('00:03:00')
        yield* eventually('woke again', occurrencesAre(['woke', 'overlap', 'woke']))
      }),
    )
  })
})

describe('new-post の根の配達の前後で落ちても、スレッド・Session・ターンは回ごとに 1 つ', () => {
  // 登録メッセージの配達が、止める位置の文を先に通らないよう、出し終えてから止める。
  const cardDelivered = eventually(
    'card delivered',
    Effect.map(allOutbound, (out) => out.length > 0 && out.every((o) => o.state === 'delivered')),
  )

  const settle = Effect.gen(function* () {
    yield* eventually('turn done', turnsEnded(1))
    yield* eventually(
      'delivered',
      Effect.map(allOutbound, (out) => out.length > 0 && out.every((o) => o.state === 'delivered')),
    )
    const threads = (yield* allConversations).filter((c) => c.parentId !== null)
    expect(threads).toHaveLength(1)
    expect((yield* allSessions).filter((s) => s.conversationId === threads[0]!.id)).toHaveLength(1)
    expect(yield* allInbound).toHaveLength(1)
    expect(yield* allTurns).toHaveLength(1)
    expect(yield* outcomes).toEqual(['woke'])
  })

  test('配達の記録の transaction の途中で落ちたら、全部巻き戻り、起こし直した後に送り直して 1 つずつになる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    const pause = pauseStatement((sql) => sql.startsWith('insert into "outbound_posts"'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post').pipe(Effect.provide(db))
        yield* boot(
          Effect.gen(function* () {
            yield* cardDelivered
            pause.arm()
            clock.ms = at('00:01:00')
            yield* Effect.promise(() => pause.reached)
          }),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, pause.transformer))
        const after = yield* Effect.all([allConversations, allInbound, allOutboundPosts]).pipe(
          Effect.provide(db),
        )
        expect(after[0].filter((c) => c.parentId !== null)).toEqual([])
        expect(after[1]).toEqual([])
        expect(after[2]).toHaveLength(1)
        yield* boot(settle)
      }),
    )
  })

  test('配達の記録の後、ターンが始まる前に落ちても、続きは記録と同じ transaction にあり 1 つずつになる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    const pause = pauseStatement((sql) => sql.startsWith('insert into "turns"'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post').pipe(Effect.provide(db))
        yield* boot(
          Effect.gen(function* () {
            yield* cardDelivered
            pause.arm()
            clock.ms = at('00:01:00')
            yield* Effect.promise(() => pause.reached)
          }),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, pause.transformer))
        const [rows, turns, posts] = yield* Effect.all([
          allInbound,
          allTurns,
          allOutboundPosts,
        ]).pipe(Effect.provide(db))
        expect(rows.map((r) => r.turnId)).toEqual([null])
        expect(turns).toHaveLength(0)
        expect(posts).toHaveLength(2)
        yield* boot(settle)
      }),
    )
  })

  test('根を出す前に落ちても、起こし直した後に根が出て 1 つずつになる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    const pause = pauseStatement((sql) => sql.startsWith('update "outbound_messages"'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post').pipe(Effect.provide(db))
        yield* boot(
          Effect.gen(function* () {
            yield* cardDelivered
            pause.arm()
            clock.ms = at('00:01:00')
            yield* Effect.promise(() => pause.reached)
          }),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, pause.transformer))
        expect((yield* allOutbound.pipe(Effect.provide(db))).map((o) => o.state)).toEqual([
          'delivered',
          'pending',
        ])
        yield* boot(settle)
      }),
    )
  })
})

const seedOther = (conversationId: ConversationId, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    yield* db.insert(schedules).values({
      agent: 'test-agent',
      conversationId,
      delivery: 'new-post',
      request: '他の人の依頼',
      rule: cronRule('* * * * *', now),
      registrant: 'other',
      registrantName: '他の人',
      registrantIsUser: false,
      nextAt: new Date(now + 30_000),
      lateLimitMs: 3_600_000,
      createdAt: new Date(now),
    })
  })

describe('スレッドの中の予定の回にも利用許可の守りが効く', () => {
  const channel = { channel: 'chat', agent: 'test-agent', room: 'C1' }

  test('根の配達の前に「利用者のみ」に下げると、利用者以外の回はスレッドを作らず access と記録される', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const gate = Promise.withResolvers<void>()
    const h = harness(() => say('はい'), {
      schedule,
      deliver: () => Effect.promise(() => gate.promise).pipe(Effect.as(['1.000100'])),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* setAccess(channel, 'everyone')
        const parent = yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
        yield* seedOther(parent.id, clock.ms)
        clock.ms = at('00:01:00')
        yield* eventually(
          'root queued',
          Effect.map(allOutbound, (out) => out.filter((o) => o.kind !== 'schedule').length === 1),
        )
        yield* setAccess(channel, 'user')
        gate.resolve()
        yield* eventually('recorded', occurrencesAre(['access']))
        expect((yield* allConversations).filter((c) => c.parentId !== null)).toEqual([])
        expect(yield* allInbound).toEqual([])
        expect(yield* allTurns).toEqual([])
      }),
    )
  })

  test('スレッドで答えを待っている間に「利用者のみ」に下げると、利用者以外の回は流れず中断になる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness((n) => (n === 0 ? parked() : say('はい')), {
      schedule,
      maxConcurrentTurns: 1,
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* setAccess(channel, 'everyone')
        const parent = yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
        yield* seedOther(parent.id, clock.ms)
        yield* (yield* Runtime).receive(inbound('塞ぐ', { room: 'D9' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        clock.ms = at('00:01:00')
        yield* eventually(
          'occurrence waits in the thread',
          Effect.map(allInbound, (rows) => rows.some((r) => r.occurrenceId !== null)),
        )
        yield* setAccess(channel, 'user')
        yield* eventually(
          'interrupted',
          Effect.map(allInbound, (rows) =>
            rows.some((r) => r.occurrenceId !== null && r.outcome === 'interrupted'),
          ),
        )
        h.sandbox.gate(0).release('hold')
        yield* eventually('blocker done', turnsEnded(1))
        expect(yield* allTurns).toHaveLength(1)
      }),
    )
  })
})

const cardsDelivered = (h: ReturnType<typeof harness>, count: number) =>
  eventually(
    `${count} cards delivered`,
    Effect.map(
      allOutbound,
      (rows) =>
        h.cards.length === count &&
        rows.filter((r) => r.kind === 'schedule').every((r) => r.state === 'delivered'),
    ),
  )

describe('登録メッセージと書き直し', () => {
  test('登録すると届け先の会話に登録メッセージが 1 つ出て、次の 3 回は予定の時刻帯の壁時計で読める', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms, '0 9 * * *', '朝の要約')
        yield* cardsDelivered(h, 1)
      }),
    )
    const [card] = h.cards
    expect(card?.kind).toBe('schedule')
    expect(card?.schedule).toMatchObject({
      request: '朝の要約',
      delivery: 'here',
      switchable: true,
      state: 'active',
      updateTs: undefined,
      times: [
        '2026-12-05 (土) 09:00 Asia/Tokyo',
        '2026-12-06 (日) 09:00 Asia/Tokyo',
        '2026-12-07 (月) 09:00 Asia/Tokyo',
      ],
    })
    expect(h.delivered).toEqual([])
  })

  test('届け方を変えると、最初の投稿を書き直す行が積まれ、同じ値への変更は何も積まない', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const registered = yield* register(clock.ms, '0 9 * * *')
        yield* cardsDelivered(h, 1)
        expect(yield* setSchedule(registered.id, registrant, { delivery: 'new-post' })).toBe(true)
        expect(yield* setSchedule(registered.id, registrant, { delivery: 'new-post' })).toBe(false)
        yield* cardsDelivered(h, 2)
        yield* Effect.sleep('100 millis')
        expect(h.cards).toHaveLength(2)
      }),
    )
    expect(h.cards[1]?.schedule).toMatchObject({
      delivery: 'new-post',
      updateTs: `${h.cards[0]!.id}.000100`,
    })
  })

  test('規則を変えると、次の 3 回と次の時刻が変更の時点から求め直され、書き直しに出る', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const registered = yield* register(clock.ms, '0 9 * * *')
        yield* cardsDelivered(h, 1)
        const rule = cronRule('30 18 * * *', clock.ms)
        expect(yield* setSchedule(registered.id, registrant, { rule }, clock.ms)).toBe(true)
        expect(yield* setSchedule(registered.id, registrant, { rule }, clock.ms)).toBe(false)
        yield* cardsDelivered(h, 2)
        const db = yield* AgentRuntimeDb
        const [row] = yield* db.select().from(schedules)
        expect(row?.nextAt?.toISOString()).toBe('2026-12-04T09:30:00.000Z')
        expect(row?.revision).toBe(1)
      }),
    )
    expect(h.cards[1]?.schedule?.times[0]).toBe('2026-12-04 (金) 18:30 Asia/Tokyo')
  })

  test('chat.update の前に落ちても、起こし直すと書き直しが出る', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const crash = { armed: false, reached: false }
    const h: ReturnType<typeof harness> = harness(() => say('はい'), {
      schedule,
      deliver: (m) =>
        m.schedule?.updateTs !== undefined && crash.armed
          ? Effect.sync(() => void (crash.reached = true)).pipe(Effect.andThen(Effect.never))
          : Effect.sync(() => {
              h.cards.push(m)
              return m.schedule?.updateTs === undefined ? [`${m.id}.000100`] : []
            }),
    })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* boot(
          Effect.gen(function* () {
            const registered = yield* register(clock.ms, '0 9 * * *')
            yield* cardsDelivered(h, 1)
            crash.armed = true
            yield* setSchedule(registered.id, registrant, { delivery: 'new-post' })
            yield* eventually(
              'update reached',
              Effect.sync(() => crash.reached),
            )
          }),
        )
        expect(h.cards).toHaveLength(1)
        crash.armed = false
        yield* boot(cardsDelivered(h, 2))
        expect(h.cards[1]?.schedule).toMatchObject({ delivery: 'new-post', updateTs: '1.000100' })
        const rows = yield* allOutbound.pipe(Effect.provide(db))
        expect(rows.map((r) => r.state)).toEqual(['delivered', 'delivered'])
      }),
    )
  })

  test('登録メッセージは、履歴にも記憶の整理にも、エージェントの発言として入らない', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const registered = yield* register(clock.ms, '0 9 * * *')
        yield* cardsDelivered(h, 1)
        expect(
          yield* readHistory(registered.conversationId, registered.conversationId, 10),
        ).toEqual([])
      }),
    )
  })

  test('threads 型の部屋の本流が届け先なら、ボタンを出さない（切り替えられない）', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const channel = { channel: 'chat', agent: 'test-agent', room: 'C9' }
        yield* setAccess(channel, 'user')
        const parent = yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
        yield* registerSchedule(
          {
            agent: 'test-agent',
            conversationId: parent.id,
            request: 'x',
            rule: cronRule('0 9 * * *', clock.ms),
            registrant,
          },
          clock.ms,
        )
        yield* cardsDelivered(h, 1)
      }),
    )
    expect(h.cards[0]?.schedule?.switchable).toBe(false)
  })
})
