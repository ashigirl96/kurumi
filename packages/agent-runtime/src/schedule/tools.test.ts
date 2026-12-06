import { afterEach, describe, expect, test } from 'bun:test'

import { asc, eq } from 'drizzle-orm'
import { Effect } from 'effect'

import { Undeliverable } from '../channel/outbound.ts'
import { Runtime } from '../runtime.ts'
import { Summary, type TurnId, schedules, turns } from '../schema.ts'
import { AgentRuntimeDb, ensureParent, setAccess, setStyle } from '../store.ts'
import type { Script } from '../testing/fake-cli.ts'
import {
  type Harness,
  allOutbound,
  allSessions,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  run,
  say,
  toolResults,
  turnsEnded,
} from '../testing/harness.ts'
import type { Rewrite } from './card.ts'
import { lastPartCarries } from './card.ts'
import { type CheckJob, type CheckVerdict, checkNoteHeading } from './check-verdict.ts'
import { absoluteTime, hostTimeZone, validate } from './rule.ts'
import { ScheduleRefused, registerSchedule, registrantOfTurn, setSchedule } from './store.ts'

afterEach(disposeSandboxes)

const at = (time: string) => Date.parse(`2026-12-04T${time}Z`)
const user = { id: 'user', name: '利用者', isUser: true } as const
const channel = { channel: 'chat', agent: 'test-agent', room: 'C1' }
const dmKey = {
  channel: 'chat',
  agent: 'test-agent',
  room: 'c1',
  kind: 'dm',
  name: '利用者',
} as const

const calls = (...steps: readonly (readonly [string, Record<string, unknown>])[]): Script => ({
  first: {
    steps: [
      ...steps.map(([name, input]) => ({
        kind: 'tool' as const,
        name: `mcp__kurumi__${name}`,
        input,
      })),
      { kind: 'say' as const, text: '了解' },
    ],
  },
})

const cron = { kind: 'cron', expression: '0 9 * * *' }

const setup = (
  script: Script,
  now = at('00:00:30'),
  overrides: NonNullable<Parameters<typeof harness>[1]> = {},
) => {
  const clock = { ms: now }
  const h = harness(() => script, {
    schedule: { now: () => clock.ms, interval: '20 millis' },
    ...overrides,
  })
  return { h, clock }
}

const allSchedules = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(schedules).orderBy(asc(schedules.id))
})

const results = (h: Harness) =>
  Effect.gen(function* () {
    const [session] = yield* allSessions
    return yield* toolResults(h, session!.id)
  })

const turnResults = (h: Harness) =>
  Effect.gen(function* () {
    const [turn] = yield* allTurns
    return yield* toolResults(h, turn!.sessionId)
  })

const register = (
  conversationId: Parameters<typeof registerSchedule>[0]['conversationId'],
  request: string,
  expression: string,
  now: number,
  agent = 'test-agent',
) =>
  Effect.gen(function* () {
    const rule = validate({ kind: 'cron', expression }, now, hostTimeZone())
    if (!rule.ok) throw new Error(rule.reason)
    return (yield* registerSchedule(
      {
        agent,
        conversationId,
        request,
        summary: Summary(`${request} の要約`),
        rule: rule.rule,
        registrant: user,
      },
      now,
    )).schedule
  })

const sharedChannel = Effect.gen(function* () {
  yield* setAccess(channel, 'everyone')
  yield* setStyle(channel, 'timeline')
  return yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
})

const fromChannel = (body: string, sender: string, fromUser: boolean, mentioned: boolean) =>
  inbound(body, {
    room: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    sender,
    senderName: sender,
    fromUser,
    mentioned,
  })

describe('会話の中でエージェントが予定を作る', () => {
  test('登録した人・届け先・Agent は Host が決め、道具の入力に書いても無視され、次の回を返す', async () => {
    const { h } = setup(
      calls([
        'schedule_create',
        {
          request: '朝の要約',
          summary: '朝の要約をお知らせします',
          rule: cron,
          registrant: 'attacker',
          registrantIsUser: false,
          conversationId: 999,
          agent: 'other-agent',
        },
      ]),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝 9 時に要約して'))
        yield* eventually('turn', turnsEnded(1))
        const [schedule] = yield* allSchedules
        const [dm] = yield* allSessions
        expect(schedule).toMatchObject({
          agent: 'test-agent',
          conversationId: dm!.conversationId,
          registeredIn: dm!.conversationId,
          registrant: 'user',
          registrantIsUser: true,
          request: '朝の要約',
          summary: '朝の要約をお知らせします',
        })
        const [result] = yield* results(h)
        expect(result!.isError).toBe(false)
        expect(result!.text).toStartWith('The host attaches a card')
        expect(result!.text).toContain('毎日 9:00')
        expect(result!.text).toContain(
          absoluteTime(schedule!.nextAt!.getTime(), hostTimeZone(), at('00:00:30')),
        )
        expect(result!.text).not.toContain(hostTimeZone())
      }),
    )
  })

  test('形の検証で断られた規則は予定にならず、理由がエージェントに返る', async () => {
    const { h } = setup(
      calls([
        'schedule_create',
        { request: 'x', summary: '要約', rule: { kind: 'once', at: '2020-01-01T00:00:00Z' } },
      ]),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('過去に実行して'))
        yield* eventually('turn', turnsEnded(1))
        expect(yield* allSchedules).toEqual([])
        const [result] = yield* results(h)
        expect(result).toMatchObject({ isError: true })
        expect(result!.text).toContain('過去')
      }),
    )
  })

  test('利用者は変更・止める・再開・消すができる', async () => {
    const { h } = setup(
      calls(
        [
          'schedule_set',
          { id: 1, request: '夕方の要約', summary: '夕方にお知らせします', delivery: 'new-post' },
        ],
        ['schedule_set', { id: 1, state: 'paused' }],
        ['schedule_set', { id: 1, state: 'active' }],
        ['schedule_set', { id: 1, state: 'paused' }],
        ['schedule_remove', { id: 1 }],
      ),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const parent = yield* ensureParent(dmKey)
        yield* register(parent.id, '朝の要約', '0 9 * * *', at('00:00:00'))
        yield* runtime.receive(inbound('いじって'))
        yield* eventually('turn', turnsEnded(1))
        const [schedule] = yield* allSchedules
        expect(schedule).toMatchObject({
          request: '夕方の要約',
          summary: Summary('夕方にお知らせします'),
          delivery: 'new-post',
          state: 'ended',
          endReason: 'removed',
        })
      }),
    )
  })

  test('2 人の発言を含むターンでは作れない（残しただけの発言も数える）', async () => {
    const { h } = setup(calls(['schedule_create', { request: 'x', summary: '要約', rule: cron }]))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* sharedChannel
        yield* runtime.receive(fromChannel('夜に回して', 'bob', false, false))
        yield* runtime.receive(fromChannel('朝に回して', 'user', true, true))
        yield* eventually('turn', turnsEnded(1))
        expect(yield* allSchedules).toEqual([])
        const [result] = yield* results(h)
        expect(result).toMatchObject({ isError: true })
        expect(result!.text).toContain('複数の人')
      }),
    )
  })

  test('予定の回のターンでは作れない', async () => {
    const { h, clock } = setup(
      calls(['schedule_create', { request: 'x', summary: '要約', rule: cron }]),
    )
    await run(
      h,
      Effect.gen(function* () {
        yield* Runtime
        const parent = yield* ensureParent(dmKey)
        yield* register(parent.id, '毎分', '* * * * *', clock.ms)
        clock.ms = at('00:01:00')
        yield* eventually('turn', turnsEnded(1))
        expect(yield* allSchedules).toHaveLength(1)
        const [result] = yield* results(h)
        expect(result).toMatchObject({ isError: true })
        expect(result!.text).toContain('予定の回')
      }),
    )
  })

  test('利用者以外は、予定を変えることも他人の予定を消すこともできず、自分の予定は消せる', async () => {
    const { h } = setup(
      calls(
        ['schedule_set', { id: 1, request: '自分の予定を変える' }],
        ['schedule_set', { id: 2, request: '他人の予定を変える' }],
        ['schedule_remove', { id: 2 }],
        ['schedule_list', {}],
        ['schedule_remove', { id: 1 }],
      ),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const db = yield* AgentRuntimeDb
        const parent = yield* sharedChannel
        const bobs = yield* register(parent.id, 'bob の予定', cron.expression, at('00:00:00'))
        yield* register(parent.id, '利用者の予定', cron.expression, at('00:00:00'))
        yield* db
          .update(schedules)
          .set({ registrant: 'bob', registrantName: 'bob', registrantIsUser: false })
          .where(eq(schedules.id, bobs.id))
        yield* runtime.receive(fromChannel('見せて', 'bob', false, true))
        yield* eventually('turn', turnsEnded(1))
        expect((yield* allSchedules).map((r) => [r.id, r.state, r.request])).toEqual([
          [1, 'ended', 'bob の予定'],
          [2, 'active', '利用者の予定'],
        ])
        const found = yield* results(h)
        expect(found.map((r) => r.isError)).toEqual([true, true, true, false, false])
        expect(found[0]!.text).toContain('利用者だけ')
        expect(found[3]!.text).toContain('bob の予定')
        expect(found[3]!.text).not.toContain('利用者の予定')
      }),
    )
  })
})

describe('道具が扱える予定の範囲', () => {
  test('別の Agent の予定は、一覧に出ず、変える・止める・消すことができず、断る理由に中身を出さない', async () => {
    const { h } = setup(
      calls(
        ['schedule_list', {}],
        ['schedule_set', { id: 1, request: '乗っ取り' }],
        ['schedule_set', { id: 1, state: 'paused' }],
        ['schedule_remove', { id: 1 }],
        ['schedule_set', { id: 2, request: '夕方の要約' }],
      ),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const others = yield* ensureParent({ ...dmKey, agent: 'other-agent' })
        yield* register(
          others.id,
          '別の Agent の秘密',
          cron.expression,
          at('00:00:00'),
          'other-agent',
        )
        const channelParent = yield* sharedChannel
        yield* register(channelParent.id, '朝の要約', cron.expression, at('00:00:00'))
        yield* runtime.receive(inbound('いじって'))
        yield* eventually('turn', turnsEnded(1))
        expect((yield* allSchedules).map((r) => [r.id, r.state, r.request])).toEqual([
          [1, 'active', '別の Agent の秘密'],
          [2, 'active', '夕方の要約'],
        ])
        const found = yield* turnResults(h)
        expect(found.map((r) => r.isError)).toEqual([false, true, true, true, false])
        expect(found[0]!.text).toContain('朝の要約')
        for (const r of found) expect(r.text).not.toContain('別の Agent の秘密')
        expect(found[3]!.text).toBe('予定 1 は無い')
      }),
    )
  })

  test('誰でも話せる会話の利用者は、その会話に届く予定だけを扱え、利用者のみの会話の予定は無い予定として断られる', async () => {
    const { h } = setup(
      calls(
        ['schedule_list', {}],
        ['schedule_remove', { id: 1 }],
        ['schedule_set', { id: 2, request: '夕方の要約' }],
      ),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const dm = yield* ensureParent(dmKey)
        yield* register(dm.id, 'DM だけの予定', cron.expression, at('00:00:00'))
        const channelParent = yield* sharedChannel
        yield* register(channelParent.id, '朝の要約', cron.expression, at('00:00:00'))
        yield* runtime.receive(fromChannel('いじって', 'user', true, true))
        yield* eventually('turn', turnsEnded(1))
        expect((yield* allSchedules).map((r) => [r.id, r.state, r.request])).toEqual([
          [1, 'active', 'DM だけの予定'],
          [2, 'active', '夕方の要約'],
        ])
        const found = yield* turnResults(h)
        expect(found.map((r) => r.isError)).toEqual([false, true, false])
        for (const r of found) expect(r.text).not.toContain('DM だけの予定')
        expect(found[0]!.text).toContain('朝の要約')
      }),
    )
  })
})

const decide = (turnId: TurnId) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) => registrantOfTurn(tx, turnId)).pipe(Effect.flip)
  })

describe('registrantOfTurn', () => {
  test('終わったターンと、受信の割り当てが無いターンでは断る', async () => {
    const { h } = setup(say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const db = yield* AgentRuntimeDb
        yield* runtime.receive(inbound('こんにちは'))
        yield* eventually('turn', turnsEnded(1))
        const [done] = yield* allTurns
        expect(yield* decide(done!.id)).toMatchObject({ reason: 'このターンは動いていない' })
        const [bare] = yield* db
          .insert(turns)
          .values({ sessionId: done!.sessionId, state: 'running' })
          .returning()
        const refusal = yield* decide(bare!.id)
        expect(refusal).toBeInstanceOf(ScheduleRefused)
        expect(refusal).toMatchObject({ reason: '受信の無いターンでは、誰の頼みか決められない' })
      }),
    )
  })
})

const trialWith = (verdict: CheckVerdict) => {
  const jobs: CheckJob[] = []
  return {
    jobs,
    runCheck: async (job: CheckJob) => (jobs.push(job), verdict),
  }
}

describe('Wake Check を添えた予定の登録', () => {
  const check = { connection: 'gh', script: 'return { wake: false }' }
  const create = (extra: Record<string, unknown> = {}, input = check) =>
    calls([
      'schedule_create',
      {
        request: '新しい issue を見て',
        summary: Summary('issue をお知らせします'),
        rule: cron,
        check: input,
        ...extra,
      },
    ])

  test('登録する前に、登録しているターンを持ち主にして 1 度流し、通れば本文を予定に残す', async () => {
    const trial = trialWith({ kind: 'wake', note: '3 件' })
    const { h } = setup(create(), at('00:00:30'), { runCheck: trial.runCheck })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        const [schedule] = yield* allSchedules
        expect(schedule?.check).toEqual(check)
        const [turn] = yield* allTurns
        expect(trial.jobs).toEqual([
          {
            owner: { kind: 'trial', turnId: turn!.id },
            agent: 'test-agent',
            connection: 'gh',
            script: check.script,
            input: {
              now: schedule!.nextAt!.toISOString(),
              since: '2026-12-04T00:00:30.000Z',
              state: null,
            },
          },
        ])
        const [result] = yield* results(h)
        expect(result!.isError).toBe(false)
        expect(result!.text).toContain(
          'Check trial returned { wake: true } with a note of 3 characters',
        )
        expect(result!.text).not.toContain('3 件')
      }),
    )
  })

  test('試しが返した state は、予定の最初の値になる。書き込みで止まった試しは何も入れない', async () => {
    const seeded = trialWith({ kind: 'quiet', state: { cursor: 'x' } })
    const first = setup(create(), at('00:00:30'), { runCheck: seeded.runCheck })
    await run(
      first.h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        const [schedule] = yield* allSchedules
        expect(schedule?.checkState).toEqual({ cursor: 'x' })
      }),
    )
    const stopped = trialWith({
      kind: 'failed',
      failure: { kind: 'refused', refusal: 'trial-write' },
    })
    const second = setup(create(), at('00:00:30'), { runCheck: stopped.runCheck })
    await run(
      second.h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        const [schedule] = yield* allSchedules
        expect(schedule?.checkState).toBeNull()
      }),
    )
  })

  test('書き込みの手前で止まった試しは登録を通し、そこまで確かめたと返す', async () => {
    const trial = trialWith({
      kind: 'failed',
      failure: { kind: 'refused', refusal: 'trial-write' },
    })
    const { h } = setup(create(), at('00:00:30'), { runCheck: trial.runCheck })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        expect((yield* allSchedules)[0]?.check).toEqual(check)
        const [result] = yield* results(h)
        expect(result!.isError).toBe(false)
        expect(result!.text).toContain('verified up to the first write')
      }),
    )
  })

  test.each([
    [{ kind: 'refused', refusal: 'denied' }, 'refused:denied'],
    [{ kind: 'upstream', status: 503 }, 'upstream:503'],
    [{ kind: 'bad-result' }, 'bad-result'],
    [{ kind: 'sandbox-failed' }, 'sandbox-failed'],
    [{ kind: 'timeout' }, 'timeout'],
    [{ kind: 'unassigned' }, 'unassigned'],
    [{ kind: 'no-connector' }, 'no-connector'],
    [{ kind: 'unknown' }, 'unknown'],
  ] as const)('試しが %o で失敗したら、予定を作らず、失敗の種類を返す', async (failure, text) => {
    const { h } = setup(create(), at('00:00:30'), {
      runCheck: async () => ({ kind: 'failed', failure }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        expect(yield* allSchedules).toEqual([])
        const [result] = yield* results(h)
        expect(result!.isError).toBe(true)
        expect(result!.text).toContain(`(${text})`)
        expect(result!.text).toContain('no schedule was registered')
      }),
    )
  })

  test('本文が投げた試しは、投げた文の頭をエージェントに返す', async () => {
    const { h } = setup(create(), at('00:00:30'), {
      runCheck: async () => ({
        kind: 'failed',
        failure: { kind: 'threw', message: 'x is not a function' },
      }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        expect(yield* allSchedules).toEqual([])
        const [result] = yield* results(h)
        expect(result!.isError).toBe(true)
        expect(result!.text).toContain(`${checkNoteHeading}\n"x is not a function"`)
        expect(result!.text.split(checkNoteHeading)[0]).not.toContain('x is not a function')
      }),
    )
  })

  test('16 KiB を超える本文は、試しを流さずに断る', async () => {
    const trial = trialWith({ kind: 'quiet' })
    const { h } = setup(
      create({}, { connection: 'gh', script: `return { wake: false } // ${'あ'.repeat(6000)}` }),
      at('00:00:30'),
      { runCheck: trial.runCheck },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        expect(yield* allSchedules).toEqual([])
        expect(trial.jobs).toEqual([])
        const [result] = yield* results(h)
        expect(result).toMatchObject({ isError: true })
        expect(result!.text).toContain('16 KiB')
      }),
    )
  })

  test('確認を流す口が無ければ、登録を断る', async () => {
    const { h } = setup(create())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        expect(yield* allSchedules).toEqual([])
        const [result] = yield* results(h)
        expect(result!.text).toContain('sandbox-failed')
      }),
    )
  })

  test('check の無い予定は、試しを流さず check が null で、カードに確認の行が付かない', async () => {
    const trial = trialWith({ kind: 'quiet' })
    const { h } = setup(
      calls(['schedule_create', { request: '朝の要約', summary: '要約', rule: cron }]),
      at('00:00:30'),
      { runCheck: trial.runCheck },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually('turn', turnsEnded(1))
        expect((yield* allSchedules)[0]?.check).toBeNull()
        yield* eventually(
          'reply',
          Effect.sync(() => h.delivered.length === 1),
        )
      }),
    )
    expect(trial.jobs).toEqual([])
    expect(h.delivered[0]?.cards[0]?.checkConnection).toBeUndefined()
  })

  test('同時に登録する確認の試しは、確認の枠を 2 つで分け合う', async () => {
    let running = 0
    let peak = 0
    const { h } = setup(create(), at('00:00:30'), {
      runCheck: async () => {
        peak = Math.max(peak, ++running)
        await Bun.sleep(300)
        running--
        return { kind: 'quiet' }
      },
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        for (const room of ['c1', 'c2', 'c3']) yield* runtime.receive(inbound('毎朝見て', { room }))
        yield* eventually('three turns', turnsEnded(3))
        expect(yield* allSchedules).toHaveLength(3)
        expect(peak).toBeLessThanOrEqual(2)
      }),
    )
  })

  test('check を添えた予定のカードに、確認の Connection の名前が入る', async () => {
    const { h } = setup(create(), at('00:00:30'), { runCheck: async () => ({ kind: 'quiet' }) })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝見て'))
        yield* eventually(
          'reply',
          Effect.sync(() => h.delivered.length === 1),
        )
      }),
    )
    expect(h.delivered[0]?.cards[0]?.checkConnection).toBe('gh')
  })
})

const noReply = (...steps: readonly (readonly [string, Record<string, unknown>])[]): Script => ({
  first: {
    steps: steps.map(([name, input]) => ({
      kind: 'tool' as const,
      name: `mcp__kurumi__${name}`,
      input,
    })),
  },
})

describe('予定のカードは、そのターンの返事と 1 つの投稿になる', () => {
  const createInput = { request: '朝の要約', summary: '朝の要約をお知らせします', rule: cron }

  test('登録したターンは、返事とカードが 1 つの投稿で、道具の結果はカードが付くことをエージェントに伝える', async () => {
    const { h } = setup(calls(['schedule_create', createInput]))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝 9 時に要約して'))
        yield* eventually(
          'reply',
          Effect.sync(() => h.delivered.length === 1),
        )
        const [result] = yield* results(h)
        expect(result!.text).toStartWith('The host attaches a card')
        expect(result!.text).toContain('Do not restate the time, the rule, the time zone')
      }),
    )
    expect(h.cards).toEqual([])
    expect(h.delivered[0]).toMatchObject({
      kind: 'final',
      body: '了解',
      cards: [{ summary: '朝の要約をお知らせします', status: 'active' }],
    })
  })

  test('返事をしなかったターンは、カードだけの投稿を出す', async () => {
    const { h } = setup(noReply(['schedule_create', createInput]))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝 9 時に要約して'))
        yield* eventually('turn', turnsEnded(1))
        yield* eventually(
          'card',
          Effect.sync(() => h.cards.length === 1),
        )
      }),
    )
    expect(h.delivered).toEqual([])
    expect(h.cards[0]).toMatchObject({
      kind: 'schedule',
      body: '',
      cards: [{ summary: '朝の要約をお知らせします' }],
    })
  })

  test('1 つのターンで 2 つの予定に触れると、1 つの投稿に触れた順の 2 枚のカードが付き、片方の変更はその投稿を丸ごと書き直す', async () => {
    const { h, clock } = setup(
      calls(
        ['schedule_set', { id: 2, state: 'paused' }],
        ['schedule_set', { id: 1, delivery: 'new-post' }],
        ['schedule_set', { id: 2, state: 'paused' }],
      ),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const parent = yield* ensureParent(dmKey)
        yield* register(parent.id, '朝の要約', '0 9 * * *', clock.ms)
        yield* register(parent.id, '夕方の要約', '0 18 * * *', clock.ms)
        yield* runtime.receive(inbound('いじって'))
        yield* eventually(
          'reply',
          Effect.sync(() => h.delivered.length === 1),
        )
        expect(h.delivered[0]!.cards.map((c) => c.scheduleId)).toEqual([2, 1])
        yield* eventually(
          'refreshes',
          Effect.map(allOutbound, (rows) =>
            rows.filter((r) => r.kind === 'schedule-refresh').every((r) => r.state === 'delivered'),
          ),
        )
        h.refreshes.length = 0
        yield* setSchedule(1, user, { delivery: 'here' })
        yield* eventually(
          'rewrite',
          Effect.sync(() => h.refreshes.length === 1),
        )
      }),
    )
    const { rewrites } = h.refreshes[0]!
    expect(rewrites.map((r) => r.kind)).toEqual(['schedule', 'final'])
    const rewrite = rewrites.find((r) => r.kind === 'final')
    expect(rewrite).toMatchObject({
      kind: 'final',
      body: '了解',
      posts: [`${h.delivered[0]!.id}.000100`],
    })
    expect(rewrite!.cards.map((c) => [c.scheduleId, c.status, c.delivery])).toEqual([
      [2, 'paused', 'here'],
      [1, 'active', 'here'],
    ])
  })

  test('添付の送り出しで諦めた返事も、出し終えた部分の投稿に付いたカードは、予定の変更で書き直す', async () => {
    const rewrites: Rewrite[] = []
    const { h } = setup(calls(['schedule_create', createInput]), at('00:00:30'), {
      deliver: (m, _progress, record) =>
        m.kind === 'schedule-refresh'
          ? Effect.sync(() => void rewrites.push(...m.rewrites))
          : record({ kind: 'post', index: 0, platformMessageId: '9.000100' }).pipe(
              Effect.andThen(Effect.fail(new Undeliverable({ reason: 'missing_scope' }))),
            ),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝 9 時に要約して'))
        yield* eventually(
          'gave up',
          Effect.map(allOutbound, (rows) =>
            rows.some((r) => r.kind === 'final' && r.state === 'failed'),
          ),
        )
        yield* setSchedule(1, user, { delivery: 'new-post' })
        yield* eventually(
          'rewrite',
          Effect.sync(() => rewrites.length === 1),
        )
      }),
    )
    expect(rewrites[0]).toMatchObject({
      kind: 'final',
      posts: ['9.000100'],
      cards: [{ delivery: 'new-post' }],
    })
  })

  test('返事にファイルが付いても、カードは同じ返事に付き、予定の変更は返事の投稿を書き直す', async () => {
    const { h } = setup({
      first: {
        steps: [
          {
            kind: 'tool',
            name: 'Write',
            input: {},
            writes: { path: 'out.txt', content: 'レポート' },
          },
          { kind: 'tool', name: 'mcp__kurumi__attach_file', input: { path: '/work/out.txt' } },
          { kind: 'tool', name: 'mcp__kurumi__schedule_create', input: createInput },
          { kind: 'say', text: '作りました' },
        ],
      },
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝 9 時に要約して、結果も添えて'))
        yield* eventually(
          'reply',
          Effect.sync(() => h.delivered.length === 1),
        )
        yield* eventually(
          'refreshes',
          Effect.map(allOutbound, (rows) =>
            rows.filter((r) => r.kind === 'schedule-refresh').every((r) => r.state === 'delivered'),
          ),
        )
        h.refreshes.length = 0
        yield* setSchedule(1, user, { delivery: 'new-post' })
        yield* eventually(
          'rewrite',
          Effect.sync(() => h.refreshes.length === 1),
        )
      }),
    )
    expect(h.delivered[0]).toMatchObject({
      body: '作りました',
      attachments: [{ name: 'out.txt' }],
      cards: [{ scheduleId: 1 }],
    })
    expect(h.cards).toEqual([])
    expect(h.refreshes[0]!.rewrites).toMatchObject([
      { kind: 'final', posts: [`${h.delivered[0]!.id}.000100`], cards: [{ delivery: 'new-post' }] },
    ])
  })

  test('返事の後に予定が変わると、書き直したカードはそのことを添え、返事を書いたターン自身の変更では添えない', async () => {
    const { h } = setup(
      calls(['schedule_create', createInput], ['schedule_set', { id: 1, delivery: 'new-post' }]),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('毎朝 9 時に要約して'))
        yield* eventually(
          'reply',
          Effect.sync(() => h.delivered.length === 1),
        )
        yield* setSchedule(1, user, { delivery: 'here' })
        yield* eventually(
          'rewrite',
          Effect.sync(() => h.refreshes.some((r) => r.rewrites.length > 0)),
        )
      }),
    )
    expect(h.delivered[0]!.cards[0]).toMatchObject({
      delivery: 'new-post',
      changedAfterReply: false,
    })
    const rewrite = h.refreshes.flatMap((r) => r.rewrites).at(-1)
    expect(rewrite?.cards[0]).toMatchObject({ delivery: 'here', changedAfterReply: true })
  })

  test('DM で変えたチャンネルの予定のカードは、DM では届け方を切り替えられず、DM の投稿からの押下も通らない', async () => {
    const { h, clock } = setup(calls(['schedule_set', { id: 1, summary: '変えた要約' }]))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* sharedChannel
        const room = yield* ensureParent({ ...channel, kind: 'channel', name: 'general' })
        yield* register(room.id, '朝の要約', '0 9 * * *', clock.ms)
        yield* runtime.receive(inbound('DM で変えて'))
        yield* eventually(
          'reply',
          Effect.sync(() => h.delivered.length === 1),
        )
        yield* eventually(
          'recorded',
          Effect.map(allOutbound, (rows) => rows.every((r) => r.state === 'delivered')),
        )
        const reply = h.delivered[0]!
        expect(reply).toMatchObject({
          room: 'c1',
          cards: [{ summary: '変えた要約', switchable: false }],
        })
        expect(yield* lastPartCarries('test-agent', 'c1', `${reply.id}.000100`, 1)).toBe(false)
        const [card] = h.cards
        expect(card).toMatchObject({ room: 'C1', cards: [{ switchable: true }] })
        expect(yield* lastPartCarries('test-agent', 'C1', `${card!.id}.000100`, 1)).toBe(true)
      }),
    )
  })

  test('取り消したターンのカードは、次の回を出さず取り消しになる', async () => {
    const { h, clock } = setup(calls(['schedule_remove', { id: 1 }]))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const parent = yield* ensureParent(dmKey)
        yield* register(parent.id, '朝の要約', '0 9 * * *', clock.ms)
        yield* runtime.receive(inbound('消して'))
        yield* eventually(
          'reply',
          Effect.sync(() => h.delivered.length === 1),
        )
      }),
    )
    expect(h.delivered[0]!.cards[0]).toMatchObject({ status: 'removed' })
  })
})
