import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'

import { Effect } from 'effect'

import { placeOf, postTarget, threadRootColumn } from './conversation-place.ts'
import type { IndicatorStop, IndicatorTarget, WorkingIndicator } from './indicator.ts'
import { sessionPaths } from './paths.ts'
import { type InboundInput, Runtime } from './runtime.ts'
import {
  createTurn,
  ensureParent,
  insertSession,
  setAccess,
  setStyle,
  transitionTurn,
} from './store.ts'
import {
  allTurns,
  deliveredRows,
  disposeSandboxes,
  eventually,
  harness,
  timelineDm,
  inbound,
  onSharedDb,
  parked,
  run,
  say,
  seedInbound,
  stopConversation,
  turnsEnded,
} from './testing/harness.ts'
import { planTurn } from './turn-input.ts'

afterEach(disposeSandboxes)

type Call = readonly ['show' | 'clear', string]

const fakeIndicator = (failing: { show?: boolean; clear?: boolean } = {}) => {
  const calls: Call[] = []
  const targets: IndicatorTarget[] = []
  const indicator: WorkingIndicator = {
    show: (target) =>
      Effect.suspend(() => {
        calls.push(['show', target.anchor])
        targets.push(target)
        return failing.show ? Effect.fail(new Error('show failed')) : Effect.void
      }),
    clear: (target) =>
      Effect.suspend(() => {
        calls.push(['clear', target.anchor])
        return failing.clear ? Effect.fail(new Error('clear failed')) : Effect.void
      }),
  }
  return { calls, targets, indicator }
}

const withIndicator = (
  script: Parameters<typeof harness>[0],
  fake: ReturnType<typeof fakeIndicator>,
  overrides: Parameters<typeof harness>[1] = {},
) => harness(script, { indicators: { chat: fake.indicator }, ...overrides })

const shownTimes = (calls: readonly Call[]) => calls.filter(([kind]) => kind === 'show').length
const cleared = (fake: ReturnType<typeof fakeIndicator>) =>
  eventually(
    'indicator cleared',
    Effect.sync(() => fake.calls.some(([kind]) => kind === 'clear')),
  )

const channelKey = { channel: 'chat', agent: 'test-agent', room: 'C1' }
const mention = (body: string, overrides: Partial<InboundInput> = {}) =>
  inbound(`<@UBOT> ${body}`, {
    room: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    mentioned: true,
    ...overrides,
  })

const row = (platformMessageId: string, wakes: boolean) => ({ platformMessageId, wakes })

describe('会話の場所', () => {
  test('列の値と場所は往復し、配達先の根はスレッドにだけある', () => {
    for (const column of ['', '1700.1', 'unrooted:7'])
      expect(threadRootColumn(placeOf(column))).toBe(column)
    expect(placeOf('unrooted:7')).toEqual({ kind: 'unrooted', occurrenceId: 7 })
    expect(['', '1700.1', 'unrooted:7'].map((c) => postTarget(placeOf(c)))).toEqual([
      undefined,
      '1700.1',
      undefined,
    ])
  })
})

const talk = (...messages: ReturnType<typeof row>[]) =>
  ({ kind: 'conversation', messages }) as const
const occurrenceInput = { kind: 'occurrence' } as const
const anchorOf = (input: Parameters<typeof planTurn>[0], column: string) =>
  planTurn(input, placeOf(column)).indicatorAnchor

describe('Working Indicator の付け先', () => {
  test('スレッドは根、本流は起こした最後の受信（起こした受信が無ければ最後の受信）、受信が無ければ付けない', () => {
    expect(anchorOf(talk(row('1.1', true)), '1.0')).toBe('1.0')
    expect(anchorOf(talk(row('2.1', true), row('2.2', true)), '')).toBe('2.2')
    expect(anchorOf(talk(row('3.1', true), row('3.2', false)), '')).toBe('3.1')
    expect(anchorOf(talk(row('4.1', false), row('4.2', false)), '')).toBe('4.2')
    expect(anchorOf(talk(), '')).toBeUndefined()
    expect(anchorOf(talk(), '1.0')).toBeUndefined()
  })

  test('予定の回は、本流と、最初の投稿がまだ無い new-post のスレッドには付ける発言が無いので付けず、スレッドでは根に付ける', () => {
    expect(anchorOf(occurrenceInput, '')).toBeUndefined()
    expect(
      anchorOf(occurrenceInput, threadRootColumn({ kind: 'unrooted', occurrenceId: 1 })),
    ).toBeUndefined()
    expect(anchorOf(occurrenceInput, '1.0')).toBe('1.0')
  })

  test('予定の回のターンは押し込みを受けず承認を尋ねず、根がまだ無いスレッドでは途中の送信をしない', () => {
    expect(planTurn(talk(row('1.1', true)), placeOf(''))).toMatchObject({
      acceptsPush: true,
      interactive: true,
      midTurnSend: true,
    })
    expect(planTurn(occurrenceInput, placeOf('1.0'))).toMatchObject({
      acceptsPush: false,
      interactive: false,
      midTurnSend: true,
    })
    expect(planTurn(occurrenceInput, { kind: 'unrooted', occurrenceId: 1 }).midTurnSend).toBe(false)
  })
})

describe('ターンの間の Working Indicator', () => {
  test('DM では、ターンを動かした受信に出し、ターンが完了したら消す', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => parked(), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('調べて', { platformMessageId: '1700.5' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        expect(fake.calls).toEqual([['show', '1700.5']])
        expect(fake.targets[0]).toEqual({
          channel: 'chat',
          agent: 'test-agent',
          room: 'c1',
          anchor: '1700.5',
        })
        expect((yield* allTurns)[0]?.indicatorAnchor).toBe('1700.5')
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        yield* cleared(fake)
      }),
    )
    expect(fake.calls).toEqual([
      ['show', '1700.5'],
      ['clear', '1700.5'],
    ])
  })

  test('threads 型の本流のメンションでは、そのメンションの ts（スレッドの根）に出す', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => say('答え'), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(mention('調べて', { platformMessageId: '1700.1' }))
        yield* eventually('turn completed', turnsEnded(1))
        yield* cleared(fake)
      }),
    )
    expect(fake.calls).toEqual([
      ['show', '1700.1'],
      ['clear', '1700.1'],
    ])
  })

  test('スレッドの中の受信では、スレッドの根に出す', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => say('答え'), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(
          mention('続きを', { platformMessageId: '1700.9', threadRoot: '1700.0' }),
        )
        yield* eventually('turn completed', turnsEnded(1))
        yield* cleared(fake)
      }),
    )
    expect(fake.calls).toEqual([
      ['show', '1700.0'],
      ['clear', '1700.0'],
    ])
  })

  test('timeline 型の本流では、起こした受信に出す', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => say('答え'), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* setStyle(channelKey, 'timeline')
        yield* runtime.receive(
          inbound('話す', {
            room: 'C1',
            conversationKind: 'channel',
            conversationName: 'general',
            platformMessageId: '1800.3',
          }),
        )
        yield* eventually('turn completed', turnsEnded(1))
        yield* cleared(fake)
      }),
    )
    expect(fake.calls).toEqual([
      ['show', '1800.3'],
      ['clear', '1800.3'],
    ])
  })

  test('止められたターンと失敗したターンでも消す', async () => {
    const stopped = fakeIndicator()
    const hStop = withIndicator(() => parked(), stopped)
    await run(
      hStop,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業', { platformMessageId: '1.1' }))
        yield* Effect.promise(() => hStop.sandbox.gate(0).reached('hold'))
        yield* stopConversation()
        yield* eventually(
          'interrupted',
          Effect.map(allTurns, (rows) => rows[0]?.state === 'interrupted'),
        )
        yield* cleared(stopped)
      }),
    )
    expect(stopped.calls).toEqual([
      ['show', '1.1'],
      ['clear', '1.1'],
    ])

    const failed = fakeIndicator()
    const hFail = withIndicator(
      () => ({ first: { finish: { isError: true, terminalReason: 'api_error', text: 'x' } } }),
      failed,
    )
    await run(
      hFail,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('失敗する', { platformMessageId: '2.1' }))
        yield* eventually(
          'failed',
          Effect.map(allTurns, (rows) => rows[0]?.state === 'failed'),
        )
        yield* cleared(failed)
      }),
    )
    expect(failed.calls).toEqual([
      ['show', '2.1'],
      ['clear', '2.1'],
    ])
  })

  test('走っている間は、決めた間隔で出し直す', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => parked(), fake, { indicatorRefreshInterval: '30 millis' })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業', { platformMessageId: '3.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* eventually(
          'refreshed',
          Effect.sync(() => shownTimes(fake.calls) >= 3),
        )
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        yield* cleared(fake)
        const after = shownTimes(fake.calls)
        yield* Effect.sleep('120 millis')
        expect(shownTimes(fake.calls)).toBe(after)
      }),
    )
  })

  test('出すのと消すのが失敗しても、ターンは止まらず、消すのは試みる', async () => {
    const fake = fakeIndicator({ show: true, clear: true })
    const h = withIndicator(() => say('答え'), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('調べて', { platformMessageId: '4.1' }))
        yield* eventually('turn completed', turnsEnded(1))
        yield* cleared(fake)
        yield* deliveredRows(1)
      }),
    )
    expect(fake.calls).toEqual([
      ['show', '4.1'],
      ['clear', '4.1'],
    ])
    expect(h.delivered.map((m) => m.body)).toEqual(['答え'])
  })

  test('チャンネルに表示の出し入れが無ければ、何も出さずに答える', async () => {
    const fake = fakeIndicator()
    const h = harness(() => say('答え'), { indicators: { other: fake.indicator } })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('調べて'))
        yield* eventually('turn completed', turnsEnded(1))
        expect((yield* allTurns)[0]?.indicatorAnchor).toBeNull()
      }),
    )
    expect(fake.calls).toEqual([])
  })
})

const target = (anchor: string, overrides: Partial<IndicatorStop> = {}) => ({
  channel: 'chat',
  agent: 'test-agent',
  room: 'c1',
  anchor,
  fromUser: true,
  ...overrides,
})

describe('表示からの停止', () => {
  test('許された人の停止は、会話の停止と同じ道でターンを中断し、中断の知らせが届く', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => parked(), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業', { platformMessageId: '5.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        expect(yield* runtime.stopFromIndicator(target('5.1'))).toBe('requested')
        yield* eventually('interrupted', turnEnded())
        expect((yield* allTurns)[0]?.endReason).toBe('stopped')
        yield* eventually(
          'notice delivered',
          Effect.sync(() => h.delivered.some((m) => m.kind === 'notice')),
        )
        yield* cleared(fake)
      }),
    )
    expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([['notice', '作業を中断しました。']])
  })

  test('会話の利用許可に合わない人の停止は捨て、ターンは走り続ける', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => parked(), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業', { platformMessageId: '6.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        expect(yield* runtime.stopFromIndicator(target('6.1', { fromUser: false }))).toBe(
          'not-allowed',
        )
        yield* Effect.sleep('200 millis')
        expect((yield* allTurns)[0]?.state).toBe('running')
        expect(fake.calls).toEqual([['show', '6.1']])
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
  })

  test('スレッドのターンは、親の会話の利用許可で確かめる', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => parked(), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(mention('調べて', { platformMessageId: '7.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        const threadStop = { ...target('7.1', { room: 'C1' }) }
        expect(yield* runtime.stopFromIndicator({ ...threadStop, fromUser: false })).toBe(
          'not-allowed',
        )
        expect(yield* runtime.stopFromIndicator(threadStop)).toBe('requested')
        yield* eventually('interrupted', turnEnded())
      }),
    )
  })

  test('走っているターンが無ければ、表示を消して no-turn を返す', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => say('答え'), fake)
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('調べて', { platformMessageId: '8.1' }))
        yield* eventually('turn completed', turnsEnded(1))
        yield* cleared(fake)
        fake.calls.length = 0
        expect(yield* runtime.stopFromIndicator(target('8.1'))).toBe('no-turn')
        expect(yield* runtime.stopFromIndicator(target('9.9'))).toBe('no-turn')
      }),
    )
    expect(fake.calls).toEqual([
      ['clear', '8.1'],
      ['clear', '9.9'],
    ])
  })
})

const turnEnded = () =>
  Effect.map(allTurns, (rows) => rows.length === 1 && rows[0]?.state === 'interrupted')

describe('整理のターンと復旧', () => {
  test('Memory の整理のターンには、表示を出さない', async () => {
    const fake = fakeIndicator()
    let clock = 0
    const h = withIndicator(() => say('答え'), fake, {
      maintenance: {
        interval: '20 millis',
        now: () => Date.now() + clock,
        nightHour: new Date(Date.now() + 3_600_000).getHours(),
      },
    })
    await onSharedDb(h, (boot) =>
      boot(
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('話す', { platformMessageId: '10.1' }))
          yield* eventually('turn completed', turnsEnded(1))
          clock += 86_400_000
          yield* eventually(
            'maintenance ran',
            Effect.map(allTurns, (rows) =>
              rows.some((t) => t.maintenance !== null && t.endedAt !== null),
            ),
          )
        }),
      ),
    )
    expect(fake.calls).toEqual([
      ['show', '10.1'],
      ['clear', '10.1'],
    ])
  })

  test('表示を付けたまま未完了で残ったターンの表示を、次の起動で消す', async () => {
    const fake = fakeIndicator()
    const h = withIndicator(() => say('答え'), fake)
    const seed = Effect.gen(function* () {
      const dirs = sessionPaths(h.agentDir, { id: 's1' })
      mkdirSync(dirs.configDir, { recursive: true })
      mkdirSync(dirs.workspaceDir, { recursive: true })
      mkdirSync(dirs.homeDir, { recursive: true })
      const conversation = yield* ensureParent({
        channel: 'chat',
        agent: 'test-agent',
        room: 'c1',
        kind: 'dm',
        name: '利用者',
      })
      yield* insertSession({ id: 's1', conversationId: conversation.id, status: 'active' })
      const seeded = yield* seedInbound({ ...inbound('落ちる前の受信'), receivedAt: new Date(0) })
      const turnId = yield* createTurn({
        sessionId: 's1',
        inboundIds: [seeded!.id],
        indicatorAnchor: '11.1',
      })
      yield* transitionTurn(turnId, 'queued', 'running', { promptUuid: 'p1' })
    })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* seed.pipe(Effect.provide(db))
        yield* boot(cleared(fake))
      }),
    )
    expect(fake.calls[0]).toEqual(['clear', '11.1'])
    expect(fake.targets).toEqual([])
  })
})
