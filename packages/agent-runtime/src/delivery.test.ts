import { afterEach, describe, expect, test } from 'bun:test'

import { Effect } from 'effect'
import { z } from 'zod'

import { type InboundInput, Runtime } from './runtime.ts'
import { type Access, setAccess, setStyle } from './store.ts'
import {
  type Harness,
  allConversations,
  allInbound,
  allSessions,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  onSharedDb,
  parked,
  run,
  say,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const key = { channel: 'chat', agent: 'test-agent', room: 'C1' }
const colleague = { sender: 'U2', senderName: 'Alice', fromUser: false }

const said = (body: string, overrides: Partial<InboundInput> = {}) =>
  inbound(body, {
    room: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    mentioned: false,
    ...overrides,
  })
const asked = (body: string, overrides: Partial<InboundInput> = {}) =>
  said(`<@UBOT> ${body}`, { mentioned: true, ...overrides })

const open = (access: Access, style: 'timeline' | 'threads') =>
  Effect.gen(function* () {
    yield* setAccess(key, access)
    yield* setStyle(key, style)
  })

const Prompt = z.object({ text: z.string(), sender: z.object({ allowed: z.boolean() }) })
const UserLine = z.object({
  type: z.literal('user'),
  message: z.object({ content: z.string() }),
})

/** CLI に届いた入力を、1 回の入力ごとに、その中の発言（本文と、送り手が許されているか）の並びで返す */
const received = (h: Harness, n = 0) =>
  h.sandbox.received(n).flatMap((line) => {
    const parsed = UserLine.safeParse(line)
    return parsed.success
      ? [
          parsed.data.message.content
            .split('\n\n')
            .map((json) => Prompt.parse(JSON.parse(json)))
            .map((p) => [p.text, p.sender.allowed] as const),
        ]
      : []
  })

const waiting = Effect.map(allInbound, (rows) =>
  rows.filter((m) => m.turnId === null && m.outcome === null).map((m) => [m.body, m.wakes]),
)

describe('流れの型（timeline）のチャンネル', () => {
  test('許された人のメンションの無い発言で動き、返事は本流に出る', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'timeline')
        expect(yield* runtime.receive(said('おはよう'))).toBe('stored')
        yield* eventually('turn completed', turnsEnded(1))
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 1),
        )
      }),
    )
    expect(h.delivered.map((m) => [m.room, m.threadRoot, m.body])).toEqual([
      ['C1', undefined, 'はい'],
    ])
  })

  test('許されない人の発言は残すだけでターンを始めず、次に動く受信と同じ束で、許されない送り手として渡る', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'timeline')
        expect(yield* runtime.receive(said('彼の案はこうです', colleague))).toBe('stored')
        yield* Effect.sleep('100 millis')
        expect(yield* allTurns).toEqual([])
        expect(yield* allSessions).toEqual([])
        expect(yield* waiting).toEqual([['彼の案はこうです', false]])

        yield* runtime.receive(said('彼の案をどう思う？'))
        yield* eventually('turn completed', turnsEnded(1))
        expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
          ['彼の案はこうです', 'answered'],
          ['彼の案をどう思う？', 'answered'],
        ])
      }),
    )
    expect(received(h)).toEqual([
      [
        ['彼の案はこうです', false],
        ['彼の案をどう思う？', true],
      ],
    ])
  })

  test('スレッドも加わったスレッドで、メンションの無い発言で動き、返事はそのスレッドへ出る', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'timeline')
        yield* runtime.receive(said('枝の話', { platformMessageId: '2.2', threadRoot: '2.1' }))
        yield* eventually('turn completed', turnsEnded(1))
        yield* runtime.receive(
          said('枝の話の横から', { ...colleague, platformMessageId: '2.3', threadRoot: '2.1' }),
        )
        expect(yield* waiting).toEqual([['枝の話の横から', false]])
        const thread = (yield* allConversations).find((c) => c.threadRoot === '2.1')
        expect(thread).toMatchObject({ joined: true, createdBy: 'user' })
      }),
    )
    expect(h.delivered.map((m) => m.threadRoot)).toEqual(['2.1'])
  })
})

describe('スレッド（threads）型のチャンネル', () => {
  test('本流では、メンションの無い発言を、許された人のものでも許されない人のものでも保存せず捨てる', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('everyone', 'threads')
        expect(yield* runtime.receive(said('雑談'))).toBe('ignored')
        yield* open('user', 'threads')
        expect(yield* runtime.receive(said('雑談', colleague))).toBe('ignored')
        expect(yield* runtime.receive(asked('調べて', colleague))).toBe('ignored')
        expect(yield* allInbound).toEqual([])
        expect((yield* allConversations).map((c) => c.threadRoot)).toEqual([''])
      }),
    )
  })

  test('加わる前のスレッドではメンションだけが届き、加わった後はメンションの無い発言も届いて同じ Session で答える', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'threads')
        const inThread = { threadRoot: '1.1' }
        expect(
          yield* runtime.receive(said('雑談', { ...inThread, platformMessageId: '1.2' })),
        ).toBe('ignored')
        expect(yield* allConversations).toHaveLength(1)

        expect(
          yield* runtime.receive(asked('ここを見て', { ...inThread, platformMessageId: '1.3' })),
        ).toBe('stored')
        yield* eventually('joined and answered', turnsEnded(1))
        expect(
          yield* runtime.receive(said('続きです', { ...inThread, platformMessageId: '1.4' })),
        ).toBe('stored')
        yield* eventually('answered without mention', turnsEnded(2))
        expect((yield* allSessions).map((s) => s.status)).toEqual(['active'])
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
    expect(h.delivered.map((m) => m.threadRoot)).toEqual(['1.1', '1.1'])
  })

  test('メンションで加わったスレッドは、ほかの発言が続いても加わったままで、別のスレッドには加わらない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('everyone', 'threads')
        yield* runtime.receive(asked('見て', { platformMessageId: '1.2', threadRoot: '1.1' }))
        yield* eventually('joined', turnsEnded(1))
        for (const [n, id] of ['1.3', '1.4', '1.5'].entries()) {
          yield* runtime.receive(
            said('また', { ...colleague, platformMessageId: id, threadRoot: '1.1' }),
          )
          yield* eventually('answered', turnsEnded(n + 2))
        }
        expect(
          yield* runtime.receive(said('別の話', { platformMessageId: '9.2', threadRoot: '9.1' })),
        ).toBe('ignored')
        expect(
          (yield* allConversations).filter((c) => c.threadRoot !== '').map((c) => c.threadRoot),
        ).toEqual(['1.1'])
      }),
    )
  })

  test('許されない人の発言は、加わったスレッドでは残すだけで、加わっていないスレッドでは捨てる。そのメンションでは加わらない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'threads')
        expect(
          yield* runtime.receive(
            asked('見て', { ...colleague, platformMessageId: '5.2', threadRoot: '5.1' }),
          ),
        ).toBe('ignored')
        expect(
          yield* runtime.receive(said('見て', { platformMessageId: '5.3', threadRoot: '5.1' })),
        ).toBe('ignored')
        expect(yield* allConversations).toHaveLength(1)

        yield* runtime.receive(asked('見て', { platformMessageId: '1.2', threadRoot: '1.1' }))
        yield* eventually('joined', turnsEnded(1))
        expect(
          yield* runtime.receive(
            said('彼の案です', { ...colleague, platformMessageId: '1.3', threadRoot: '1.1' }),
          ),
        ).toBe('stored')
        yield* Effect.sleep('100 millis')
        expect(yield* allTurns).toHaveLength(1)
        expect(yield* waiting).toEqual([['彼の案です', false]])

        yield* runtime.receive(said('どう思う？', { platformMessageId: '1.4', threadRoot: '1.1' }))
        yield* eventually('answered', turnsEnded(2))
      }),
    )
    expect(received(h, 1)).toEqual([
      [
        ['彼の案です', false],
        ['どう思う？', true],
      ],
    ])
  })

  test('許可の無い部屋では、メンションの無い発言を保存せず、案内はメンションした利用者にだけ返す', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setStyle(key, 'timeline')
        expect(yield* runtime.receive(said('雑談'))).toBe('ignored')
        expect(yield* runtime.receive(said('雑談', colleague))).toBe('ignored')
        expect(yield* runtime.receive(asked('調べて', colleague))).toBe('ignored')
        expect(yield* runtime.receive(asked('調べて'))).toBe('not-allowed')
        expect(yield* allInbound).toEqual([])
      }),
    )
  })
})

describe('残しただけの発言と走っているターン', () => {
  test('走っているターンには押し込まず、押し込む受信が来たときに、その前の分も同じ入力で渡す', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'timeline')
        yield* runtime.receive(said('作業して'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))

        yield* runtime.receive(said('彼の案です', colleague))
        yield* Effect.sleep('100 millis')
        expect(received(h)).toEqual([[['作業して', true]]])
        expect(yield* waiting).toEqual([['彼の案です', false]])

        yield* runtime.receive(said('そういえば'))
        yield* eventually(
          'pushed',
          Effect.sync(() => received(h).length === 2),
        )
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
          ['作業して', 'answered'],
          ['彼の案です', 'answered'],
          ['そういえば', 'answered'],
        ])
      }),
    )
    expect(received(h)).toEqual([
      [['作業して', true]],
      [
        ['彼の案です', false],
        ['そういえば', true],
      ],
    ])
  })

  test('残しただけの発言は、走っていたターンが終わっても、起こす受信が来るまで待つだけで、新しいターンを始めない', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'timeline')
        yield* runtime.receive(said('作業して'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(said('彼の案です', colleague))
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        yield* Effect.sleep('100 millis')
        expect(yield* allTurns).toHaveLength(1)
        expect(yield* waiting).toEqual([['彼の案です', false]])
      }),
    )
  })

  test('新しい Session を始めても、残しただけの発言だけではターンを始めない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'timeline')
        yield* runtime.receive(said('始めよう'))
        yield* eventually('first turn', turnsEnded(1))
        yield* runtime.receive(said('彼の案です', colleague))
        expect(yield* runtime.receive(said('/reset', { mentioned: true }))).toBe('new-session')
        yield* Effect.sleep('100 millis')
        expect(yield* allTurns).toHaveLength(1)
        expect((yield* allSessions).map((s) => s.status)).toEqual(['ended', 'active'])
        expect(yield* waiting).toEqual([['彼の案です', false]])
      }),
    )
  })

  test('Host の再起動でも、残しただけの発言は取り消されず、ターンも始まらず、次に動く受信と一緒に渡る', async () => {
    const h = harness(() => say('はい'))
    await onSharedDb(h, (boot) =>
      Effect.gen(function* () {
        yield* boot(
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* open('user', 'timeline')
            yield* runtime.receive(said('彼の案です', colleague))
          }),
        )
        yield* boot(
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* Effect.sleep('100 millis')
            expect(yield* allTurns).toEqual([])
            expect(yield* waiting).toEqual([['彼の案です', false]])
            yield* runtime.receive(said('どう思う？'))
            yield* eventually('turn completed', turnsEnded(1))
          }),
        )
      }),
    )
    expect(received(h)).toEqual([
      [
        ['彼の案です', false],
        ['どう思う？', true],
      ],
    ])
  })

  test('1 秒ごとの利用許可の確認でも、停止でも、残しただけの発言は取り消されない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'timeline')
        yield* runtime.receive(said('彼の案です', colleague))
        yield* Effect.sleep('1200 millis')
        expect(yield* waiting).toEqual([['彼の案です', false]])
        expect(yield* runtime.receive(said('/stop', { mentioned: true }))).toBe('stop')
        expect(yield* waiting).toEqual([['彼の案です', false]])
      }),
    )
  })
})

describe('型を変える', () => {
  test('Host を再起動せずに次の受信から効き、会話、Session、会話履歴は消えない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'threads')
        yield* runtime.receive(asked('始めよう', { platformMessageId: '1.1' }))
        yield* eventually('first', turnsEnded(1))
        const before = {
          conversations: yield* allConversations,
          sessions: yield* allSessions,
          inbound: yield* allInbound,
        }

        expect(yield* runtime.receive(said('本流の雑談'))).toBe('ignored')
        yield* setStyle(key, 'timeline')
        expect(yield* runtime.receive(said('本流の話'))).toBe('stored')
        yield* eventually('answered in the main stream', turnsEnded(2))
        yield* setStyle(key, 'threads')
        expect(yield* runtime.receive(said('また雑談'))).toBe('ignored')

        expect(yield* allConversations).toEqual(before.conversations)
        expect((yield* allSessions).slice(0, 1)).toEqual(before.sessions)
        expect((yield* allInbound).slice(0, 1)).toEqual(before.inbound)
      }),
    )
  })
})
