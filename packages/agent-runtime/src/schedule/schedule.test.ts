import { afterEach, describe, expect, test } from 'bun:test'

import { asc } from 'drizzle-orm'
import { Deferred, Effect } from 'effect'
import { Statement } from 'effect/sql'

import { type OutboundToDeliver, footnoteSeparator } from '../channel/outbound.ts'
import { Undeliverable } from '../channel/outbound.ts'
import { placeOf } from '../conversation-place.ts'
import { Runtime } from '../runtime.ts'
import { type ConversationId, Summary, inboundMessages, occurrences, schedules } from '../schema.ts'
import { readHistory } from '../search.ts'
import { AgentRuntimeDb, ensureParent, ensureThread, setAccess } from '../store.ts'
import {
  allConversations,
  allInbound,
  allOutboundPosts,
  allOutbound,
  allSessions,
  allTurns,
  disposeSandboxes,
  eventually,
  firstPrompt,
  harness,
  deliverAndRecord,
  inbound,
  onSharedDb,
  parked,
  pauseStatement,
  run,
  say,
  seedInbound,
  send,
  turnsEnded,
} from '../testing/harness.ts'
import { type ScheduleRule, validate } from './rule.ts'
import {
  ScheduleRefused,
  listOccurrences,
  pauseSchedule,
  registerSchedule,
  removeSchedule,
  resumeSchedule,
  setSchedule,
} from './store.ts'
import { sweepSchedules } from './sweep.ts'

afterEach(disposeSandboxes)

const minute = 60_000
const at = (time: string) => Date.parse(`2026-12-04T${time}Z`)
const registrant = { id: 'user', name: '利用者', isUser: true } as const

const cardKinds: readonly string[] = ['schedule', 'schedule-refresh']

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
        summary: Summary(`${request} の要約`),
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
const lateNotices = Effect.map(allOutbound, (rows) =>
  rows.filter((r) => r.idempotencyKey.startsWith('late:')),
)
const lateNoticeDelivered = eventually(
  'late notice',
  Effect.map(lateNotices, (rows) => rows.length === 1 && rows[0]!.state === 'delivered'),
)
/** 数を渡さなければ、積まれた分が全部届いたら真 */
const answersDelivered = (count?: number) =>
  Effect.map(allOutbound, (rows) => {
    const answers = rows.filter((r) => !cardKinds.includes(r.kind))
    return (
      (count === undefined ? answers.length > 0 : answers.length === count) &&
      answers.every((r) => r.state === 'delivered')
    )
  })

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
              out.filter((o) => !cardKinds.includes(o.kind) && o.state === 'delivered').length ===
              2,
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
            expect(yield* lateNotices).toEqual([])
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
            yield* lateNoticeDelivered
            const [notice] = yield* lateNotices
            const [headline, footnote] = notice!.body.split(footnoteSeparator)
            expect(headline).toContain('「今日の予定をまとめて の要約」の予定を見送りました')
            expect(headline).toContain('12/8 (火) 0:00 Asia/Tokyo の回は')
            expect(headline).toContain('次の回は 12/9 (水) 0:00 Asia/Tokyo です')
            expect(headline).not.toMatch(/cron|\* \*/)
            expect(footnote).toBe('kurumi schedule show 1')
          }),
        )
      }),
    )
  })

  test('1 回きりの予定を見送ったら、届け先の会話に次の回が無いことを知らせる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* registerRule({ kind: 'once', at: '2026-12-04T00:01:00Z' }, clock.ms).pipe(
          Effect.provide(db),
        )
        clock.ms = at('00:01:00') + 25 * 60 * minute
        yield* boot(
          Effect.gen(function* () {
            yield* lateNoticeDelivered
            expect(yield* outcomes).toEqual(['late'])
            expect(yield* allTurns).toHaveLength(0)
            const [notice] = yield* lateNotices
            expect(notice!.body).toContain('12/4 (金) 0:01 の回は')
            expect(notice!.body).toContain('この予定に、次の回はありません')
            expect(notice!.body).not.toContain('それより前')
            const [session] = yield* allSessions
            expect(notice!.sessionId).toBe(session!.id)
          }),
        )
      }),
    )
  })
})

describe('見送った回の知らせを出さない・変える場合', () => {
  const channel = { channel: 'chat', agent: 'test-agent', room: 'C1' } as const
  const registerInChannel = (
    now: number,
    who: { id: string; name: string; isUser: boolean },
    extra: {
      rule?: ScheduleRule
      lateLimitMs?: number
      limits?: { active: number; days: number }
    } = {},
  ) =>
    Effect.gen(function* () {
      yield* setAccess(channel, 'everyone')
      const parent = yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
      const { schedule } = yield* registerSchedule(
        {
          agent: 'test-agent',
          conversationId: parent.id,
          request: '依頼',
          summary: Summary('依頼の要約'),
          rule: extra.rule ?? cronRule('* * * * *', now),
          registrant: who,
          lateLimitMs: extra.lateLimitMs ?? 30_000,
          ...(extra.limits && { limits: extra.limits }),
        },
        now,
      )
      return schedule
    })

  test('利用許可を外した会話には、遅れた回でも知らせない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        yield* registerInChannel(at('00:00:30'), registrant)
        yield* setAccess(channel, undefined)
        yield* sweepSchedules(at('00:05:45'), new Set())
        expect(yield* outcomes).toEqual(['late', 'late', 'late', 'late', 'late'])
        expect(yield* lateNotices).toEqual([])
      }),
    )
  })

  test('次の回が期限より後なら、次の回は無いと知らせる', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        yield* registerInChannel(
          at('00:00:30'),
          { id: 'bot', name: 'bot', isUser: false },
          {
            rule: cronRule('0 0 * * *', at('00:00:30')),
            lateLimitMs: 60 * minute,
            limits: { active: 5, days: 1 },
          },
        )
        yield* sweepSchedules(at('17:00:00'), new Set())
        const [notice] = yield* lateNotices
        expect(notice!.body).toContain('この予定に、次の回はありません')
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
          yield* sweepSchedules(at('00:01:00'), new Set())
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
          const thread = yield* ensureThread(parent, { kind: 'thread', root: '111.000' }, 'user')
          yield* registerSchedule(
            {
              agent: 'test-agent',
              conversationId: thread.id,
              request: '依頼',
              summary: Summary('依頼の要約'),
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
  test('回ごとに依頼も途中経過も出さず、答えだけを本流へ新しく投稿し、利用者の返信はその投稿のスレッドで同じ Session が受ける', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(
      (n) =>
        n < 2
          ? { first: { steps: [send('途中経過'), { kind: 'say', text: 'まとめました' }] } }
          : say('続きです'),
      { schedule },
    )
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '今日の予定をまとめて', 'c1', 'new-post')
        clock.ms = at('00:01:00')
        yield* eventually('turn', turnsEnded(1))
        clock.ms = at('00:02:00')
        yield* eventually('second turn', turnsEnded(2))
        yield* eventually('answers delivered', answersDelivered())
        const [first] = h.delivered
        yield* (yield* Runtime).receive(inbound('続けて', { threadRoot: `${first!.id}.000100` }))
        yield* eventually('reply turn', turnsEnded(3))
        yield* eventually('reply delivered', answersDelivered())
      }),
    )
    expect(h.delivered.filter((m) => m.body.includes('今日の予定をまとめて'))).toEqual([])
    const roots = h.delivered.filter((m) => m.threadRoot === undefined)
    expect(roots.map((m) => [m.kind, m.body])).toEqual([
      ['final', 'まとめました'],
      ['final', 'まとめました'],
    ])
    const [root1] = roots.map((m) => `${m.id}.000100`)
    expect(
      h.delivered.filter((m) => m.threadRoot !== undefined).map((m) => [m.threadRoot, m.body]),
    ).toEqual([[root1, '続きです']])
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false, true])
    // 最初の投稿の前の仮の根は、エージェントに見せない。
    expect(firstPrompt(h, 0)).not.toContain('unrooted:')
  })

  test('threads 型の部屋の本流が届け先なら、here でも依頼を出さずに答えを本流へ新しく投稿する', async () => {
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
            summary: Summary('依頼の要約'),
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
    expect(h.delivered.map((m) => [m.threadRoot === undefined, m.kind, m.body])).toEqual([
      [true, 'final', 'はい'],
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

describe('new-post の回が答えている間', () => {
  test('次の回は、前の回が動いていて飛ばしたと記録され、答え終えた後の回は流れる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness((n) => (n === 0 ? parked() : say('はい')), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post')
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

describe('new-post の回の答えが届いてから記録されるまでに、そのスレッドへ返信が来ても', () => {
  test('送信は止まらず、返信にはそのスレッドで答える', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const delivered: OutboundToDeliver[] = []
    let runtime: typeof Runtime.Service | undefined
    const h = harness((n) => say(n === 0 ? 'まとめました' : '返信に答えます'), {
      schedule,
      deliver: deliverAndRecord((m) =>
        Effect.gen(function* () {
          const ts = `${m.id}.000100`
          if (m.kind === 'schedule') return [ts]
          if (m.kind === 'schedule-refresh') return []
          delivered.push(m)
          if (m.body === 'まとめました')
            yield* runtime!.receive(inbound('続けて', { threadRoot: ts }))
          return [ts]
        }),
      ),
    })
    await run(
      h,
      Effect.gen(function* () {
        runtime = yield* Runtime
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post')
        clock.ms = at('00:01:00')
        yield* eventually('both answers delivered', answersDelivered(2))
      }),
    )
    const [answer, reply] = delivered
    expect([answer, reply].map((m) => [m?.threadRoot, m?.body])).toEqual([
      [undefined, 'まとめました'],
      [`${answer!.id}.000100`, '返信に答えます'],
    ])
  })
})

describe('new-post の回の答えの 1 つ目の部分を記録した時点で', () => {
  test('配達が終わっていなくても、その投稿がスレッドの根になる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), {
      schedule,
      deliver: (m, _progress, record) =>
        m.kind === 'schedule'
          ? record({ kind: 'post', index: 0, platformMessageId: `${m.id}.000100` })
          : record({ kind: 'post', index: 0, platformMessageId: 'ANSWER.1' }).pipe(
              Effect.andThen(Effect.fail(new Error('続きが届かない'))),
            ),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post')
        clock.ms = at('00:01:00')
        yield* eventually(
          'thread rooted by the first part',
          Effect.map(allConversations, (rows) =>
            rows.some((c) => c.parentId !== null && placeOf(c.threadRoot).kind === 'thread'),
          ),
        )
        const thread = (yield* allConversations).find((c) => c.parentId !== null)
        expect(placeOf(thread!.threadRoot)).toEqual({ kind: 'thread', root: 'ANSWER.1' })
        expect(
          (yield* allOutbound).some((o) => o.state === 'delivered' && o.kind === 'final'),
        ).toBe(false)
      }),
    )
  })
})

describe('new-post の回の答えの 2 つ目以降の部分が届かなくても', () => {
  const firstPart = 'ANSWER.1'

  /** `hold` なら、返信に答え終えるまで、続きの部分の失敗を止めておく。時間で送り直しを待たず、返信が配達の最中に届く */
  const replyToFirstPart = async (failure: Effect.Effect<void, unknown>, hold: boolean) => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const replies: OutboundToDeliver[] = []
    const gate = Deferred.makeUnsafe<void>()
    let answerAttempts = 0
    const h = harness((n) => say(n === 0 ? 'はい' : '返信に答えます'), {
      schedule,
      deliver: (m, _progress, record) => {
        if (m.kind === 'schedule-refresh') return Effect.void
        if (m.kind !== 'schedule' && m.body === 'はい') {
          // 1 つ目の部分だけを記録し、続きの部分で失敗する。送り直しは続きから出る。
          return answerAttempts++ === 0
            ? record({ kind: 'post', index: 0, platformMessageId: firstPart }).pipe(
                Effect.andThen(hold ? Deferred.await(gate) : Effect.void),
                Effect.andThen(failure),
              )
            : Effect.void
        }
        if (m.kind !== 'schedule') replies.push(m)
        return record({ kind: 'post', index: 0, platformMessageId: `${m.id}.000100` })
      },
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post')
        clock.ms = at('00:01:00')
        yield* eventually(
          'first part is the root',
          Effect.map(allConversations, (rows) =>
            rows.some((c) => c.parentId !== null && c.threadRoot === firstPart),
          ),
        )
        yield* eventually('turn done', turnsEnded(1))
        if (!hold)
          yield* eventually(
            'answer given up',
            Effect.map(
              allOutbound,
              (rows) => rows.find((o) => o.body === 'はい')?.state === 'failed',
            ),
          )
        expect((yield* allOutbound).find((o) => o.body === 'はい')?.state).not.toBe('delivered')
        yield* runtime.receive(inbound('続けて', { threadRoot: firstPart }))
        yield* eventually('reply turn done', turnsEnded(2))
        yield* Deferred.succeed(gate, undefined)
        yield* eventually(
          'reply delivered',
          Effect.map(allOutbound, (rows) =>
            rows.some((o) => o.body === '返信に答えます' && o.state === 'delivered'),
          ),
        )
        const thread = (yield* allConversations).find((c) => c.threadRoot === firstPart)!
        const sessions = (yield* allSessions).filter((s) => s.conversationId === thread.id)
        expect(sessions).toHaveLength(1)
        expect((yield* allTurns).filter((t) => t.sessionId === sessions[0]!.id)).toHaveLength(2)
      }),
    )
    expect(replies[0]).toMatchObject({ threadRoot: firstPart, body: '返信に答えます' })
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
  }

  test('配達が 1 度失敗している間も、1 つ目の部分のスレッドへの返信は予定の回の Session が答える', () =>
    replyToFirstPart(Effect.fail(new Error('続きが届かない')), true))

  test('配達が Undeliverable で諦められた後も、1 つ目の部分のスレッドへの返信は予定の回の Session が答える', () =>
    replyToFirstPart(Effect.fail(new Undeliverable({ reason: 'not_in_channel' })), false))
})

describe('new-post の回の最初の投稿の配達の前後で落ちても、スレッド・Session・ターンは回ごとに 1 つ', () => {
  // カードの配達が、止める位置の文を先に通らないよう、出し終えてから止める。
  const cardDeliveredBeforeStopPoint = eventually(
    'card delivered',
    Effect.map(allOutbound, (out) => out.length > 0 && out.every((o) => o.state === 'delivered')),
  )

  const settle = Effect.gen(function* () {
    yield* eventually('turn done', turnsEnded(1))
    yield* eventually('answer delivered', answersDelivered(1))
    const threads = (yield* allConversations).filter((c) => c.parentId !== null)
    expect(threads).toHaveLength(1)
    const posts = yield* allOutboundPosts
    expect(
      posts.filter((p) => p.conversationId === threads[0]!.id).map((p) => p.platformMessageId),
    ).toEqual([threads[0]!.threadRoot])
    expect((yield* allSessions).filter((s) => s.conversationId === threads[0]!.id)).toHaveLength(1)
    expect(yield* allInbound).toHaveLength(1)
    expect(yield* allTurns).toHaveLength(1)
    expect(yield* outcomes).toEqual(['woke'])
  })

  test('最初の投稿の配達の記録の途中で落ちたら、記録は巻き戻り、送り直した投稿がスレッドの根になる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    // 記録を止めている間にターンの後始末が DB を待たないよう、ターンが終わるまで答えの配達を待たせる。
    const gate = Promise.withResolvers<void>()
    const answers: OutboundToDeliver[] = []
    const h = harness(() => say('はい'), {
      schedule,
      deliver: deliverAndRecord((m) =>
        m.kind === 'schedule'
          ? Effect.succeed([`${m.id}.000100`])
          : Effect.promise(() => gate.promise).pipe(
              Effect.map(() => (answers.push(m), [`${m.id}.000100`])),
            ),
      ),
    })
    const pause = pauseStatement((sql) => sql.startsWith('insert into "outbound_posts"'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post').pipe(Effect.provide(db))
        yield* boot(
          Effect.gen(function* () {
            yield* cardDeliveredBeforeStopPoint
            clock.ms = at('00:01:00')
            yield* eventually('turn done', turnsEnded(1))
            pause.arm()
            gate.resolve()
            yield* Effect.promise(() => pause.reached)
          }),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, pause.transformer))
        expect(yield* allOutboundPosts.pipe(Effect.provide(db))).toHaveLength(1)
        yield* boot(settle)
      }),
    )
    expect(answers.map((m) => [m.threadRoot, m.body])).toEqual([
      [undefined, 'はい'],
      [undefined, 'はい'],
    ])
  })

  test('回を記録した後、ターンが始まる前に落ちても、起こし直した後に 1 つずつになる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    const pause = pauseStatement((sql) => sql.startsWith('insert into "turns"'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* register(clock.ms, '* * * * *', '依頼', 'c1', 'new-post').pipe(Effect.provide(db))
        yield* boot(
          Effect.gen(function* () {
            yield* cardDeliveredBeforeStopPoint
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
    expect(h.delivered.map((m) => [m.threadRoot, m.body])).toEqual([[undefined, 'はい']])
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
      summary: Summary('他の人の依頼'),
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

const refreshesDelivered = (h: ReturnType<typeof harness>, count: number) =>
  eventually(
    `${count} refreshes delivered`,
    Effect.map(
      allOutbound,
      (rows) =>
        h.refreshes.length === count &&
        rows.filter((r) => r.kind === 'schedule-refresh').every((r) => r.state === 'delivered'),
    ),
  )

describe('予定のカードと書き直し', () => {
  test('登録すると届け先の会話にカードだけの投稿が 1 つ出て、規則は相対の言葉でなく書かれる', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms, '0 9 * * *', '朝の要約')
        yield* cardsDelivered(h, 1)
      }),
    )
    const [post] = h.cards
    expect(post?.kind).toBe('schedule')
    expect(post?.body).toBe('')
    expect(post?.cards).toHaveLength(1)
    const [card] = post!.cards
    expect(card).toMatchObject({
      summary: Summary('朝の要約 の要約'),
      status: 'active',
      delivery: 'here',
      switchable: false,
      unworded: undefined,
    })
    expect(card?.when).toContain('毎日 9:00')
    expect(JSON.stringify(card)).not.toMatch(/今日|明日|あと/)
    expect(h.delivered).toEqual([])
  })

  test('繰り返しのカードは次の時刻を並べず、規則の言葉だけで書き、起点のある every は起点の日付を添える', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* register(clock.ms, '0 9 * * *', '朝の要約')
        const biweekly = everyRule(
          { every: { weeks: 2 }, at: '10:00', anchor: '2026-12-08', timeZone: 'Asia/Tokyo' },
          clock.ms,
        )
        yield* registerRule(biweekly, clock.ms, '隔週の要約')
        yield* cardsDelivered(h, 2)
      }),
    )
    const cards = h.cards.flatMap((post) => post.cards)
    expect(cards[0]?.when).toStartWith('毎日 9:00')
    expect(cards[1]?.when).toStartWith('隔週 火曜 10:00（')
    expect(cards[1]?.when).toEndWith('12/8 から）')
    for (const card of cards) {
      expect(card).not.toHaveProperty('upcoming')
      expect(JSON.stringify(card)).not.toMatch(/\d+\/\d+ \(.\) \d+:\d{2}/)
    }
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
        yield* refreshesDelivered(h, 1)
        yield* Effect.sleep('100 millis')
        expect(h.refreshes).toHaveLength(1)
      }),
    )
    expect(h.refreshes[0]?.rewrites).toMatchObject([
      { kind: 'schedule', posts: [`${h.cards[0]!.id}.000100`], cards: [{ delivery: 'new-post' }] },
    ])
  })

  test('規則を変えると、次の時刻が変更の時点から求め直され、書き直しに出る', async () => {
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
        yield* refreshesDelivered(h, 1)
        const db = yield* AgentRuntimeDb
        const [row] = yield* db.select().from(schedules)
        expect(row?.nextAt?.toISOString()).toBe('2026-12-04T09:30:00.000Z')
        expect(row?.revision).toBe(1)
      }),
    )
    const [card] = h.refreshes[0]!.rewrites[0]!.cards
    expect(card?.when).toContain('毎日 18:30')
  })

  test('止める・再開・取り消しは、カードの状態を書き直し、取り消した予定は次の回を出さない', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const registered = yield* register(clock.ms, '0 9 * * *')
        yield* cardsDelivered(h, 1)
        yield* pauseSchedule(registered.id, registrant, clock.ms)
        yield* refreshesDelivered(h, 1)
        yield* resumeSchedule(registered.id, registrant, clock.ms)
        yield* refreshesDelivered(h, 2)
        yield* removeSchedule(registered.id, registrant, clock.ms)
        yield* refreshesDelivered(h, 3)
      }),
    )
    const cards = h.refreshes.map((r) => r.rewrites[0]!.cards[0]!)
    expect(cards.map((c) => c.status)).toEqual(['paused', 'active', 'removed'])
  })

  test('1 回きりの予定が最後まで動くと、カードが完了に書き直される', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* registerRule({ kind: 'once', at: '2026-12-04T00:01:00Z' }, clock.ms)
        yield* cardsDelivered(h, 1)
        clock.ms = at('00:01:00')
        yield* eventually('turn', turnsEnded(1))
        yield* refreshesDelivered(h, 1)
      }),
    )
    expect(h.refreshes[0]!.rewrites[0]!.cards[0]).toMatchObject({ status: 'done' })
  })

  test('chat.update の前に落ちても、起こし直すと書き直しが出る', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const crash = { armed: false, reached: false }
    const h: ReturnType<typeof harness> = harness(() => say('はい'), {
      schedule,
      deliver: deliverAndRecord((m) =>
        m.kind === 'schedule-refresh' && crash.armed
          ? Effect.sync(() => void (crash.reached = true)).pipe(Effect.andThen(Effect.never))
          : Effect.sync(() => {
              if (m.kind === 'schedule') h.cards.push(m)
              if (m.kind === 'schedule-refresh') h.refreshes.push(m)
              return m.kind === 'schedule' ? [`${m.id}.000100`] : []
            }),
      ),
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
        expect(h.refreshes).toHaveLength(0)
        crash.armed = false
        yield* boot(refreshesDelivered(h, 1))
        expect(h.refreshes[0]?.rewrites[0]).toMatchObject({
          posts: ['1.000100'],
          cards: [{ delivery: 'new-post' }],
        })
        const rows = yield* allOutbound.pipe(Effect.provide(db))
        expect(rows.map((r) => r.state)).toEqual(['delivered', 'delivered'])
      }),
    )
  })

  test('カードは、履歴にも記憶の整理にも、エージェントの発言として入らない', async () => {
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

  test('DM では届け方の切り替えを出さず、threads 型の部屋の本流でも出さない（切り替えられない）', async () => {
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
            summary: Summary('x の要約'),
            rule: cronRule('0 9 * * *', clock.ms),
            registrant,
          },
          clock.ms,
        )
        yield* register(clock.ms, '0 9 * * *')
        yield* cardsDelivered(h, 2)
      }),
    )
    expect(h.cards.map((p) => p.cards[0]?.switchable)).toEqual([false, false])
  })
})
