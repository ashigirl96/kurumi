import { afterEach, describe, expect, test } from 'bun:test'

import { asc } from 'drizzle-orm'
import { Effect } from 'effect'

import { Runtime } from './runtime.ts'
import { hostTimeZone, validate } from './schedule-rule.ts'
import {
  type Actor,
  type ScheduleLimits,
  ScheduleRefused,
  extendSchedule,
  listUnannouncedNotices,
  markNoticeAnnounced,
  pauseSchedule,
  registerSchedule,
  removeSchedule,
  resumeSchedule,
  stopFromNotice,
} from './schedule-store.ts'
import { Summary, occurrences, scheduleNotices, schedules } from './schema.ts'
import { AgentRuntimeDb, ensureParent, setAccess, setStyle } from './store.ts'
import type { Script } from './testing/fake-cli.ts'
import {
  type Harness,
  allSessions,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  run,
  say,
  toolResults,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const day = 86_400_000
const at = (time: string) => Date.parse(`2026-12-04T${time}Z`)
const user: Actor = { id: 'user', name: '利用者', isUser: true }
const bob: Actor = { id: 'bob', name: 'bob', isUser: false }
const channel = { channel: 'chat', agent: 'test-agent', room: 'C1' }
const limits: ScheduleLimits = { active: 3, days: 30 }

const rule = (expression: string, now: number) => {
  const checked = validate({ kind: 'cron', expression }, now, hostTimeZone())
  if (!checked.ok) throw new Error(checked.reason)
  return checked.rule
}

const createCall = { kind: 'tool' as const, name: 'mcp__kurumi__schedule_create' }

const creates = (count: number): Script => ({
  first: {
    steps: [
      ...Array.from({ length: count }, (_, i) => ({
        ...createCall,
        input: {
          request: `依頼 ${i}`,
          summary: Summary(`要約`),
          rule: { kind: 'cron', expression: '0 9 * * *' },
        },
      })),
      { kind: 'say' as const, text: '了解' },
    ],
  },
})

const sharedChannel = Effect.gen(function* () {
  yield* setAccess(channel, 'everyone')
  yield* setStyle(channel, 'timeline')
  return yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
})

const fromBob = (body: string) =>
  inbound(body, {
    room: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    sender: 'bob',
    senderName: 'bob',
    fromUser: false,
    mentioned: true,
  })

const clockOf = (start: number) => {
  const clock = { ms: start }
  return { clock, schedule: { now: () => clock.ms, interval: '20 millis' } as const }
}

const register = (
  conversationId: Parameters<typeof registerSchedule>[0]['conversationId'],
  registrant: Actor,
  now: number,
  expression = '* * * * *',
  withLimits: ScheduleLimits = limits,
) =>
  registerSchedule(
    {
      agent: 'test-agent',
      conversationId,
      request: `${registrant.id} の依頼`,
      summary: Summary(`${registrant.id} の依頼の要約`),
      rule: rule(expression, now),
      registrant,
      limits: withLimits,
    },
    now,
  )

const allSchedules = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(schedules).orderBy(asc(schedules.id))
})

const allNotices = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(scheduleNotices).orderBy(asc(scheduleNotices.id))
})

const outcomesOf = (scheduleId: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db.select().from(occurrences).orderBy(asc(occurrences.scheduledAt))
    return rows.filter((r) => r.scheduleId === scheduleId).map((r) => r.outcome)
  })

const results = (h: Harness) =>
  Effect.gen(function* () {
    const [session] = yield* allSessions
    return yield* toolResults(h, session!.id)
  })

describe('全員に許した部屋で利用者以外が予定を作る', () => {
  test('予定は件数と期限の上限付きで作られ、利用者の DM に出す知らせの行が積まれる', async () => {
    const notified: string[] = []
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => creates(1), {
      schedule,
    })
    await run(
      h,
      Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* Runtime).inbox.scheduleNotices.onNotice(
            'test-agent',
            Effect.sync(() => void notified.push('test-agent')),
          )
          yield* sharedChannel
          yield* (yield* Runtime).receive(fromBob('毎朝 9 時に'))
          yield* eventually('turn', turnsEnded(1))
          const [created] = yield* allSchedules
          expect(created).toMatchObject({ registrant: 'bob', registrantIsUser: false })
          expect(created!.expiresAt?.getTime()).toBe(clock.ms + 30 * day)
          const [notice] = yield* allNotices
          expect(notice).toMatchObject({ scheduleId: created!.id, kind: 'registered', dmTs: null })
          yield* eventually(
            'notified',
            Effect.sync(() => notified.length === 1),
          )
        }),
      ),
    )
  })

  test('上限を超える登録は理由付きで断られ、設定を変えると次の登録から上限が変わる', async () => {
    const { schedule } = clockOf(at('00:00:30'))
    const current = { active: 1, days: 5 }
    const h = harness((n) => creates(n === 0 ? 2 : 1), {
      schedule,
      scheduleLimits: () => Effect.sync(() => current),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* sharedChannel
        const runtime = yield* Runtime
        yield* runtime.receive(fromBob('二つ作って'))
        yield* eventually('first turn', turnsEnded(1))
        expect((yield* allSchedules).map((r) => r.request)).toEqual(['依頼 0'])
        const found = yield* results(h)
        expect(found.map((r) => r.isError)).toEqual([false, true])
        expect(found[1]!.text).toContain('1 件')
        expect((yield* allSchedules)[0]!.expiresAt!.getTime() % day).toBe(
          (at('00:00:30') + 5 * day) % day,
        )
        current.active = 2
        yield* runtime.receive(fromBob('もう一つ'))
        yield* eventually('second turn', turnsEnded(2))
        expect((yield* allSchedules).map((r) => r.request)).toEqual(['依頼 0', '依頼 0'])
      }),
    )
  })

  test('同時の登録でも上限を超えず、消した予定は数えない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const parent = yield* sharedChannel
        const now = at('00:00:30')
        const outcomes = yield* Effect.all(
          Array.from({ length: 6 }, () =>
            register(parent.id, bob, now).pipe(
              Effect.match({ onSuccess: () => 'ok', onFailure: () => 'refused' }),
            ),
          ),
          { concurrency: 'unbounded' },
        )
        expect(outcomes.filter((o) => o === 'ok')).toHaveLength(3)
        expect(yield* allSchedules).toHaveLength(3)
        const refused = yield* register(parent.id, bob, now).pipe(Effect.flip)
        expect(refused).toBeInstanceOf(ScheduleRefused)
        yield* removeSchedule(1, bob, now)
        yield* register(parent.id, bob, now)
        expect(yield* allSchedules).toHaveLength(4)
      }),
    )
  })

  test('止めた予定は上限に数えず、再開するときに上限を数え直す', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const parent = yield* sharedChannel
        const now = at('00:00:30')
        const first = (yield* register(parent.id, bob, now)).schedule
        yield* register(parent.id, bob, now)
        yield* register(parent.id, bob, now)
        expect(yield* pauseSchedule(first.id, user, now)).toBe(true)
        yield* register(parent.id, bob, now)
        expect(yield* resumeSchedule(first.id, user, now, limits).pipe(Effect.flip)).toMatchObject({
          reason: expect.stringContaining('3 件'),
        })
        expect((yield* allSchedules)[0]!.state).toBe('paused')
        expect(yield* resumeSchedule(first.id, user, now, { active: 4, days: 30 })).toBe(true)
        expect((yield* allSchedules)[0]!.state).toBe('active')
      }),
    )
  })

  test('利用者のみの部屋での登録と、上限を渡されない登録は断られる。利用者の登録は上限に掛からない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const parent = yield* sharedChannel
        const now = at('00:00:30')
        yield* setAccess(channel, 'user')
        expect(yield* register(parent.id, bob, now).pipe(Effect.flip)).toMatchObject({
          reason: '届け先の会話は許可されていない',
        })
        yield* setAccess(channel, 'everyone')
        const noLimits = registerSchedule(
          {
            agent: 'test-agent',
            conversationId: parent.id,
            request: 'x',
            summary: Summary('x の要約'),
            rule: rule('* * * * *', now),
            registrant: bob,
          },
          now,
        )
        expect(yield* Effect.flip(noLimits)).toBeInstanceOf(ScheduleRefused)
        for (let i = 0; i < 5; i += 1) yield* register(parent.id, user, now)
        const rows = yield* allSchedules
        expect(rows).toHaveLength(5)
        expect(rows.every((r) => r.expiresAt === null)).toBe(true)
        expect(yield* allNotices).toEqual([])
      }),
    )
  })
})

const otherRoom = (level: 'user' | 'everyone') =>
  Effect.gen(function* () {
    const other = { ...channel, room: 'C0' }
    yield* ensureParent({ ...other, kind: 'channel', name: 'other' })
    yield* setAccess(other, level)
  })

describe('利用許可は届け先の部屋から読み、ほかの部屋の利用許可に左右されない', () => {
  test('先に作られた利用者のみの部屋があっても、全員に許した部屋では利用者以外が登録できる', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        yield* otherRoom('user')
        const parent = yield* sharedChannel
        const { schedule } = yield* register(parent.id, bob, at('00:00:30'))
        expect(schedule.registrant).toBe('bob')
      }),
    )
  })

  test('先に作られた全員に許した部屋があっても、利用者のみに下げた部屋の利用者以外の回は access と記録される', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        yield* otherRoom('everyone')
        const parent = yield* sharedChannel
        const others = (yield* register(parent.id, bob, clock.ms)).schedule
        yield* setAccess(channel, 'user')
        clock.ms = at('00:01:00')
        yield* eventually(
          'recorded',
          Effect.map(outcomesOf(others.id), (o) => o.length === 1),
        )
        expect(yield* outcomesOf(others.id)).toEqual(['access'])
      }),
    )
  })
})

describe('利用者以外の予定の回は、その時点の利用許可で決まる', () => {
  test('部屋を利用者のみに下げると利用者以外の回は access と記録され、利用者の予定は流れ続ける', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const parent = yield* sharedChannel
        const others = (yield* register(parent.id, bob, clock.ms)).schedule
        const users = (yield* register(parent.id, user, clock.ms)).schedule
        yield* setAccess(channel, 'user')
        clock.ms = at('00:01:00')
        yield* eventually(
          'recorded',
          Effect.map(outcomesOf(others.id), (o) => o.length === 1),
        )
        yield* eventually('user ran', turnsEnded(1))
        expect(yield* outcomesOf(others.id)).toEqual(['access'])
        expect(yield* outcomesOf(users.id)).toEqual(['woke'])
        expect((yield* allSchedules).map((r) => r.state)).toEqual(['active', 'active'])
      }),
    )
  })

  test('全員に許した部屋の利用者以外の回は、承認を尋ねないターンとして動く', async () => {
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), { schedule })
    await run(
      h,
      Effect.gen(function* () {
        const parent = yield* sharedChannel
        yield* register(parent.id, bob, clock.ms)
        clock.ms = at('00:01:00')
        yield* eventually('turn', turnsEnded(1))
      }),
    )
    expect(h.gateway.registered.map((g) => g.interactive)).toEqual([false])
  })
})

const withClock = async (
  body: (clock: { ms: number }) => Parameters<typeof run<void, unknown>>[1],
) => {
  const { clock, schedule } = clockOf(at('00:00:30'))
  await run(
    harness(() => say('はい'), { schedule }),
    body(clock),
  )
}

describe('期限', () => {
  test('期限を過ぎた予定は流れず、終了にして利用者の DM に知らせる行を積む。利用者の予定は終わらない', async () => {
    const notified: string[] = []
    const { clock, schedule } = clockOf(at('00:00:30'))
    const h = harness(() => say('はい'), {
      schedule,
    })
    await run(
      h,
      Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* Runtime).inbox.scheduleNotices.onNotice(
            'test-agent',
            Effect.sync(() => void notified.push('test-agent')),
          )
          const parent = yield* sharedChannel
          const others = (yield* register(parent.id, bob, clock.ms, '* * * * *', {
            active: 3,
            days: 1,
          })).schedule
          const users = (yield* register(parent.id, user, clock.ms, '0 0 1 1 *')).schedule
          clock.ms += day + 30_000
          yield* eventually(
            'ended',
            Effect.map(allSchedules, (rows) => rows[0]!.state === 'ended'),
          )
          const [first, second] = yield* allSchedules
          expect(first).toMatchObject({
            id: others.id,
            state: 'ended',
            endReason: 'expired',
            nextAt: null,
          })
          expect(second).toMatchObject({ id: users.id, state: 'active' })
          expect((yield* allNotices).map((n) => [n.kind, n.eventAt.getTime()])).toEqual([
            ['registered', at('00:00:30')],
            ['expired', at('00:00:30') + day],
          ])
          expect(yield* outcomesOf(others.id)).toEqual([])
          yield* eventually(
            'notified',
            Effect.sync(() => notified.includes('test-agent')),
          )
          yield* eventually(
            'card expired',
            Effect.sync(() =>
              h.refreshes.some((r) => r.rewrites[0]?.cards[0]?.status === 'expired'),
            ),
          )
        }),
      ),
    )
  })

  test('止めている予定も、期限を過ぎれば終了にして利用者の DM に知らせる行を積む', async () => {
    await withClock((clock) =>
      Effect.gen(function* () {
        const parent = yield* sharedChannel
        const others = (yield* register(parent.id, bob, clock.ms, '* * * * *', {
          active: 3,
          days: 1,
        })).schedule
        yield* pauseSchedule(others.id, user, clock.ms)
        clock.ms += day + 30_000
        yield* eventually(
          'ended',
          Effect.map(allSchedules, (rows) => rows[0]!.state === 'ended'),
        )
        expect((yield* allSchedules)[0]).toMatchObject({ endReason: 'expired', nextAt: null })
        expect((yield* allNotices).map((n) => n.kind)).toEqual(['registered', 'expired'])
      }),
    )
  })

  test('延長すると、また流れる。期限切れからの延長は上限を数え直し、期限の無い予定は延長できない', async () => {
    await withClock((clock) =>
      Effect.gen(function* () {
        const parent = yield* sharedChannel
        const one = (yield* register(parent.id, bob, clock.ms, '* * * * *', { active: 1, days: 1 }))
          .schedule
        const users = (yield* register(parent.id, user, clock.ms, '0 0 1 1 *')).schedule
        clock.ms += day + 30_000
        yield* eventually(
          'ended',
          Effect.map(allSchedules, (rows) => rows[0]!.state === 'ended'),
        )

        const other = (yield* register(parent.id, bob, clock.ms, '0 0 1 1 *', {
          active: 1,
          days: 1,
        })).schedule
        expect(
          yield* extendSchedule(one.id, user, { days: 2, limit: 1 }, clock.ms).pipe(Effect.flip),
        ).toMatchObject({ reason: expect.stringContaining('1 件') })
        expect((yield* allSchedules)[0]!.state).toBe('ended')

        expect(yield* extendSchedule(other.id, user, { days: 1, limit: 1 }, clock.ms)).toBe(true)
        yield* removeSchedule(other.id, user, clock.ms)
        expect(yield* extendSchedule(one.id, user, { days: 2, limit: 1 }, clock.ms)).toBe(true)
        const [revived] = yield* allSchedules
        expect(revived).toMatchObject({ state: 'active', endReason: null })
        expect(revived!.expiresAt!.getTime()).toBe(clock.ms + 2 * day)
        expect(revived!.nextAt!.getTime()).toBeGreaterThan(clock.ms)
        clock.ms += 60_000
        yield* eventually(
          'woke',
          Effect.map(outcomesOf(one.id), (o) => o.includes('woke')),
        )

        expect(
          yield* extendSchedule(users.id, user, { days: 1, limit: 3 }, clock.ms).pipe(Effect.flip),
        ).toBeInstanceOf(ScheduleRefused)
        expect(
          yield* extendSchedule(one.id, bob, { days: 1, limit: 3 }, clock.ms).pipe(Effect.flip),
        ).toBeInstanceOf(ScheduleRefused)
      }),
    )
  })
})

describe('DM の知らせ', () => {
  test('出していない知らせだけを返し、止めるボタンは記録した DM の投稿と合うときに 1 度だけ予定を止める', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const parent = yield* sharedChannel
        const now = at('00:00:30')
        const { schedule } = yield* register(parent.id, bob, now)
        const [pending] = yield* listUnannouncedNotices('test-agent')
        expect(pending).toMatchObject({ kind: 'registered', registrant: 'bob', room: 'C1' })
        expect(yield* listUnannouncedNotices('other-agent')).toEqual([])

        const dm = { room: 'D1', ts: '1.1' }
        expect(yield* stopFromNotice('test-agent', pending!.id, dm, now)).toBeUndefined()
        yield* markNoticeAnnounced(pending!.id, dm.room, dm.ts)
        expect(yield* listUnannouncedNotices('test-agent')).toEqual([])

        for (const wrong of [
          { room: 'D2', ts: '1.1' },
          { room: 'D1', ts: '9.9' },
        ])
          expect(yield* stopFromNotice('test-agent', pending!.id, wrong, now)).toBeUndefined()
        expect(yield* stopFromNotice('other-agent', pending!.id, dm, now)).toBeUndefined()
        expect((yield* allSchedules)[0]!.state).toBe('active')

        const stopped = yield* stopFromNotice('test-agent', pending!.id, dm, now)
        expect(stopped).toMatchObject({ scheduleId: schedule.id, state: 'paused' })
        expect((yield* allNotices)[0]!.stoppedAt?.getTime()).toBe(now)
        expect(yield* stopFromNotice('test-agent', pending!.id, dm, now)).toBeUndefined()
      }),
    )
  })
})
