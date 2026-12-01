import { afterEach, describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import { type InboundInput, Runtime } from './runtime.ts'
import { setAccess, setStyle } from './store.ts'
import {
  allConversations,
  allInbound,
  allSessions,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  parked,
  resetConversation,
  run,
  say,
  stopConversation,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const channelKey = { channel: 'chat', agent: 'test-agent', room: 'C1' }

const mention = (body: string, overrides: Partial<InboundInput> = {}) =>
  inbound(`<@UBOT> ${body}`, {
    room: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    mentioned: true,
    ...overrides,
  })

describe('threads 型のチャンネルのメンション', () => {
  test('本流でのメンションは、その発言を根とするスレッドの会話の新しい Session で答え、返事はそのスレッドへ出る', async () => {
    const h = harness(() => say('スレッドで答えます'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        expect(yield* runtime.receive(mention('調べて', { platformMessageId: '1700.1' }))).toBe(
          'stored',
        )
        yield* eventually('turn completed', turnsEnded(1))
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 1),
        )

        const [parent, thread] = yield* allConversations
        expect(parent).toMatchObject({
          room: 'C1',
          threadRoot: '',
          parentId: null,
          style: 'threads',
        })
        expect(thread).toMatchObject({
          room: 'C1',
          threadRoot: '1700.1',
          parentId: parent!.id,
          kind: 'channel',
          name: 'general',
          style: null,
          access: null,
          joined: true,
          createdBy: 'mention',
        })
        expect((yield* allSessions).map((s) => s.conversationId)).toEqual([thread!.id])
        expect(
          (yield* allInbound).map((m) => [m.conversationId, m.platformMessageId, m.mentioned]),
        ).toEqual([[thread!.id, '1700.1', true]])
      }),
    )
    expect(h.delivered.map((m) => [m.room, m.threadRoot, m.body])).toEqual([
      ['C1', '1700.1', 'スレッドで答えます'],
    ])
  })

  test('メンションごとに別のスレッドと Session になり、同じスレッドの返信は同じ Session の文脈で続く', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(mention('一つ目', { platformMessageId: '1.1' }))
        yield* eventually('first', turnsEnded(1))
        yield* runtime.receive(mention('二つ目', { platformMessageId: '2.1' }))
        yield* eventually('second', turnsEnded(2))
        yield* runtime.receive(
          mention('一つ目の続き', { platformMessageId: '1.2', threadRoot: '1.1' }),
        )
        yield* eventually('third', turnsEnded(3))

        expect((yield* allSessions).map((s) => s.status)).toEqual(['active', 'active'])
        expect((yield* allConversations).map((c) => c.threadRoot)).toEqual(['', '1.1', '2.1'])
        expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false, true])
      }),
    )
    expect(h.delivered.map((m) => m.threadRoot)).toEqual(['1.1', '2.1', '1.1'])
  })

  test('スレッドの中でのメンションは、そのスレッドの会話に届き、返事は同じスレッドへ出る', async () => {
    const h = harness(() => say('スレッドの中で答えます'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(mention('これ見て', { platformMessageId: '9.2', threadRoot: '9.1' }))
        yield* eventually('turn completed', turnsEnded(1))
        const thread = (yield* allConversations).find((c) => c.threadRoot === '9.1')
        expect(thread).toMatchObject({ createdBy: 'mention', joined: true })
        expect((yield* allInbound).map((m) => m.conversationId)).toEqual([thread!.id])
      }),
    )
    expect(h.delivered.map((m) => m.threadRoot)).toEqual(['9.1'])
  })

  test('メンションの無い発言は、本流では残すだけで、加わっていないスレッドでは保存せず、スレッドの行も作らない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        const quiet = { mentioned: false }
        expect(yield* runtime.receive(mention('雑談', quiet))).toBe('stored')
        expect(yield* runtime.receive(mention('雑談', { ...quiet, threadRoot: '1.1' }))).toBe(
          'ignored',
        )
        expect((yield* allInbound).map((m) => [m.body, m.wakes])).toEqual([['<@UBOT> 雑談', false]])
        expect((yield* allConversations).map((c) => c.threadRoot)).toEqual([''])
      }),
    )
  })

  test('同じメンションの再配達は重複で、スレッドも Session も増えない', async () => {
    const h = harness(() => say('一度だけ'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        const message = mention('調べて', { platformMessageId: '1.1' })
        expect(yield* runtime.receive(message)).toBe('stored')
        expect(yield* runtime.receive(message)).toBe('duplicate')
        yield* eventually('turn completed', turnsEnded(1))
        expect(yield* allSessions).toHaveLength(1)
        expect(yield* allConversations).toHaveLength(2)
      }),
    )
  })

  test('利用許可は親の会話に従うので、未許可のチャンネルではスレッドの中でも答えず、行を作らない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        expect(yield* runtime.receive(mention('調べて', { threadRoot: '1.1' }))).toBe('not-allowed')
        expect(yield* allConversations).toEqual([])
      }),
    )
  })
})

describe('DM のスレッド', () => {
  test('本流とスレッドは別の Session を持ち、スレッドへの返信は同じスレッドへ答える', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('本流の話', { room: 'D1', platformMessageId: '1.1' }))
        yield* eventually('main', turnsEnded(1))
        yield* runtime.receive(
          inbound('枝の話', { room: 'D1', platformMessageId: '1.2', threadRoot: '1.1' }),
        )
        yield* eventually('thread', turnsEnded(2))
        yield* runtime.receive(
          inbound('枝の続き', { room: 'D1', platformMessageId: '1.3', threadRoot: '1.1' }),
        )
        yield* eventually('thread again', turnsEnded(3))
        yield* runtime.receive(inbound('本流の続き', { room: 'D1', platformMessageId: '1.4' }))
        yield* eventually('main again', turnsEnded(4))

        const [parent, thread] = yield* allConversations
        expect(parent).toMatchObject({ kind: 'dm', style: 'timeline', access: 'user' })
        expect(thread).toMatchObject({
          threadRoot: '1.1',
          parentId: parent!.id,
          style: null,
          access: null,
          joined: true,
          createdBy: 'user',
        })
        const sessions = yield* allSessions
        expect(sessions.map((s) => s.conversationId)).toEqual([parent!.id, thread!.id])
        expect(new Set(sessions.map((s) => s.id)).size).toBe(2)
        expect(sessions.every((s) => s.claudeSessionId !== null)).toBe(true)
        expect(sessions[0]!.claudeSessionId).not.toBe(sessions[1]!.claudeSessionId)
        // スレッドの最初のターンは、本流の 1 つ目のターンの終わりから fork する。
        expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true, true, true])
      }),
    )
    expect(h.delivered.map((m) => [m.room, m.threadRoot])).toEqual([
      ['D1', undefined],
      ['D1', '1.1'],
      ['D1', '1.1'],
      ['D1', undefined],
    ])
  })

  test('スレッドで話したことは、親の会話のターンの入力に入らない', async () => {
    const h = harness((n) => say(n === 1 ? '枝の答え' : 'はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('本流の話', { room: 'D1', platformMessageId: '1.1' }))
        yield* eventually('main', turnsEnded(1))
        yield* runtime.receive(
          inbound('枝の話', { room: 'D1', platformMessageId: '1.2', threadRoot: '1.1' }),
        )
        yield* eventually('thread', turnsEnded(2))
        yield* runtime.receive(inbound('本流の続き', { room: 'D1', platformMessageId: '1.3' }))
        yield* eventually('main again', turnsEnded(3))
      }),
    )
    const parentInput = JSON.stringify(h.sandbox.received(2))
    expect(parentInput).toContain('本流の続き')
    expect(parentInput).not.toContain('枝の話')
    expect(parentInput).not.toContain('枝の答え')
  })
})

describe('利用許可を下げたとき', () => {
  test('親の会話とそのスレッドで走っているターンが、すべて止まって、それぞれの場に知らされる', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(mention('一つ目', { platformMessageId: '1.1' }))
        yield* runtime.receive(mention('二つ目', { platformMessageId: '2.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))

        yield* setAccess(channelKey, undefined)
        yield* eventually(
          'both stopped',
          Effect.map(
            allTurns,
            (rows) => rows.filter((t) => t.state === 'interrupted').length === 2,
          ),
        )
        yield* eventually(
          'notices delivered',
          Effect.sync(() => h.delivered.length === 2),
        )
      }),
    )
    expect(h.delivered.map((m) => `${m.room} ${m.threadRoot} ${m.body}`).toSorted()).toEqual([
      'C1 1.1 作業を中断しました。',
      'C1 2.1 作業を中断しました。',
    ])
  })

  test('ほかの親の会話のスレッドのターンは止まらない', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* setAccess({ ...channelKey, room: 'C2' }, 'user')
        yield* runtime.receive(mention('こちら', { platformMessageId: '1.1' }))
        yield* runtime.receive(mention('あちら', { room: 'C2', platformMessageId: '1.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))

        yield* setAccess({ ...channelKey, room: 'C2' }, undefined)
        yield* eventually(
          'one stopped',
          Effect.map(allTurns, (rows) => rows.some((t) => t.state === 'interrupted')),
        )
        yield* Effect.sleep('300 millis')
        expect((yield* allTurns).map((t) => t.state)).toEqual(['running', 'interrupted'])
      }),
    )
  })
})

describe('管理の CLI の停止とやり直し', () => {
  test('スレッドの会話の停止は、そのスレッドのターンだけを止める', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(mention('スレッドで作業して', { platformMessageId: '1.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))

        yield* stopConversation({ room: 'C1', threadRoot: '1.1' })
        yield* eventually(
          'turn stopped',
          Effect.map(allTurns, (rows) => rows.map((t) => t.state).join() === 'interrupted'),
        )
      }),
    )
  })

  test('親の会話のやり直しは親の会話の Session だけを替え、スレッドの Session とターンには触れない', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* setStyle(channelKey, 'timeline')
        yield* runtime.receive(mention('本流で作業して', { platformMessageId: '1.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(
          inbound('スレッドで続けて', {
            room: 'C1',
            conversationKind: 'channel',
            threadRoot: '1.1',
            platformMessageId: '1.2',
          }),
        )
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))

        yield* resetConversation({ room: 'C1', conversationKind: 'channel' })
        yield* eventually(
          'parent turn stopped',
          Effect.map(allTurns, (rows) => rows.some((t) => t.state === 'interrupted')),
        )
        const byThread = (yield* allSessions).map((s) => `${s.threadRoot}|${s.status}`)
        expect(byThread.toSorted()).toEqual(['1.1|active', '|active', '|ended'])
        expect((yield* allTurns).map((t) => t.state).toSorted()).toEqual(['interrupted', 'running'])
      }),
    )
  })
})
