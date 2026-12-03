import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Effect } from 'effect'

import { type InboundInput, Runtime } from './runtime.ts'
import { setAccess, setStyle } from './store.ts'
import {
  allConversations,
  allInbound,
  allOutbound,
  allSessions,
  allTurns,
  deliveredRows,
  disposeSandboxes,
  eventually,
  firstPrompt,
  harness,
  timelineDm,
  inbound,
  inherited,
  parked,
  pathsOf,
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
        yield* deliveredRows(3)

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
        yield* deliveredRows(1)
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
        expect(yield* runtime.receive(mention('調べて', { threadRoot: '1.1' }))).toBe(
          'access-requested',
        )
        expect(yield* allConversations).toEqual([])
      }),
    )
  })
})

const main = (body: string, overrides: Partial<InboundInput> = {}) =>
  mention(body, { mentioned: false, ...overrides })

describe('threads 型のメンションのスレッドの引き継ぎ', () => {
  test('最初のターンの入力に、根より前の本流の発言が古い順に入り、利用者には知らせない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(main('明日は晴れ'))
        yield* runtime.receive(
          main('傘は要らない', { sender: 'U2', senderName: 'Alice', fromUser: false }),
        )
        yield* runtime.receive(mention('どう思う？', { platformMessageId: '1.1' }))
        yield* eventually('answered', turnsEnded(1))
        const prompt = firstPrompt(h, 0)
        expect(inherited(prompt).map((e) => [e.text, e.sender?.allowed])).toEqual([
          ['<@UBOT> 明日は晴れ', true],
          ['<@UBOT> 傘は要らない', false],
        ])
        expect(prompt).toContain('<@UBOT> どう思う？')
        expect((yield* allOutbound).filter((o) => o.kind === 'notice')).toEqual([])
      }),
    )
  })

  test('先に本流でメンションした発言は入り、そのスレッドの中の発言と返事は入らない', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        const start = Date.now()
        yield* runtime.receive(main('前の話', { receivedAt: new Date(start - 3000) }))
        yield* runtime.receive(
          mention('合言葉は「カフカ」だよ', {
            platformMessageId: '1.1',
            receivedAt: new Date(start - 2000),
          }),
        )
        yield* eventually('first thread', turnsEnded(1))
        yield* runtime.receive(
          main('スレッドの中の話', { threadRoot: '1.1', receivedAt: new Date(start - 1000) }),
        )
        yield* eventually('reply in first thread', turnsEnded(2))
        yield* runtime.receive(
          mention('合言葉は？', { platformMessageId: '2.2', receivedAt: new Date(start) }),
        )
        yield* eventually('second thread', turnsEnded(3))
        expect(inherited(firstPrompt(h, 2)).map((e) => e.text)).toEqual([
          '<@UBOT> 前の話',
          '<@UBOT> 合言葉は「カフカ」だよ',
        ])
      }),
    )
  })

  test('本流に残した発言を、加わったスレッドが加わる前の発言として読んでも、1 度だけ入る', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        const start = Date.now()
        const rootAt = new Date(start - 2000)
        yield* runtime.receive(main('根になる話', { platformMessageId: '1.1', receivedAt: rootAt }))
        yield* runtime.receive(
          mention('見て', {
            threadRoot: '1.1',
            platformMessageId: '1.2',
            receivedAt: new Date(start - 1000),
            earlierInThread: Effect.succeed([
              {
                platformMessageId: '1.1',
                sender: 'user',
                senderName: '利用者',
                fromUser: true,
                mentioned: false,
                body: '<@UBOT> 根になる話',
                receivedAt: rootAt,
              },
            ]),
          }),
        )
        yield* eventually('joined thread', turnsEnded(1))
        const roots = (yield* allInbound).filter((r) => r.platformMessageId === '1.1')
        expect(roots).toHaveLength(2)
        yield* runtime.receive(
          mention('どう思う？', { platformMessageId: '2.2', receivedAt: new Date(start) }),
        )
        yield* eventually('second thread', turnsEnded(2))
        expect(inherited(firstPrompt(h, 1)).map((e) => e.text)).toEqual(['<@UBOT> 根になる話'])
      }),
    )
  })

  test('根より後の時刻の本流の発言は入らない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        const rootAt = Date.now()
        yield* runtime.receive(main('前の話', { receivedAt: new Date(rootAt - 1000) }))
        yield* runtime.receive(main('後の話', { receivedAt: new Date(rootAt + 1000) }))
        yield* runtime.receive(
          mention('どう思う？', { platformMessageId: '1.1', receivedAt: new Date(rootAt) }),
        )
        yield* eventually('answered', turnsEnded(1))
        expect(inherited(firstPrompt(h, 0)).map((e) => e.text)).toEqual(['<@UBOT> 前の話'])
      }),
    )
  })

  test('本流の発言は直近 50 件までしか入らない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        const start = Date.now() - 100_000
        for (let i = 1; i <= 51; i++)
          yield* runtime.receive(main(`話${i}`, { receivedAt: new Date(start + i) }))
        yield* runtime.receive(mention('まとめて', { platformMessageId: '1.1' }))
        yield* eventually('answered', turnsEnded(1))
        const texts = inherited(firstPrompt(h, 0)).map((e) => e.text)
        expect(texts).toHaveLength(50)
        expect([texts[0], texts.at(-1)]).toEqual(['<@UBOT> 話2', '<@UBOT> 話51'])
      }),
    )
  })

  test('親の会話の最後の Reset より前の発言は入らない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        // threads 型の親は Session を持たず Reset できないので、timeline 型のうちに Reset してから型を変える。
        yield* setStyle(channelKey, 'timeline')
        yield* runtime.receive(main('やり直す前の話'))
        yield* eventually('timeline turn', turnsEnded(1))
        yield* resetConversation({ room: 'C1' })
        yield* setStyle(channelKey, 'threads')
        yield* runtime.receive(main('やり直した後の話'))
        yield* runtime.receive(mention('どう思う？', { platformMessageId: '1.1' }))
        yield* eventually('answered', turnsEnded(2))
        // Reset の前の整理のターンも CLI を起こすので、スレッドの CLI は最後に起きたものである。
        const last = h.sandbox.spawns.length - 1
        expect(inherited(firstPrompt(h, last)).map((e) => e.text)).toEqual([
          '<@UBOT> やり直した後の話',
        ])
      }),
    )
  })

  test('2 回目のターンは resume で続き、本流の発言を入れ直さない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        yield* runtime.receive(main('本流の話'))
        yield* runtime.receive(mention('どう思う？', { platformMessageId: '1.1' }))
        yield* eventually('first', turnsEnded(1))
        yield* runtime.receive(main('続き', { threadRoot: '1.1' }))
        yield* eventually('second', turnsEnded(2))
        expect(h.sandbox.spawns[1]!.resume).toBe(true)
        expect(firstPrompt(h, 1)).not.toContain('本流の話')
      }),
    )
  })

  test('会話記録が読めないときの組み直しに、引き継いだ本流の発言とスレッドの発言の両方が入る', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(channelKey, 'user')
        const rootAt = Date.now()
        yield* runtime.receive(main('前の話', { receivedAt: new Date(rootAt - 1000) }))
        yield* runtime.receive(
          mention('どう思う？', { platformMessageId: '1.1', receivedAt: new Date(rootAt) }),
        )
        yield* eventually('first', turnsEnded(1))
        yield* runtime.receive(main('後の話', { receivedAt: new Date(rootAt + 1000) }))
        const thread = (yield* allSessions)[0]!
        const dir = join(pathsOf(h, thread).configDir, 'projects')
        for (const f of readdirSync(dir, { recursive: true }))
          if (String(f).endsWith('.jsonl')) writeFileSync(join(dir, String(f)), '')
        yield* runtime.receive(main('続き', { threadRoot: '1.1' }))
        yield* eventually('rebuilt', turnsEnded(2))
        const prompt = firstPrompt(h, 1)
        expect(inherited(prompt).map((e) => e.text)).toEqual(['<@UBOT> 前の話'])
        const own = JSON.parse(
          prompt
            .split('\n')
            .find(
              (l, i, lines) =>
                l.startsWith('[{') && lines[i - 1]!.includes('会話の記録を読めなかった'),
            )!,
        )
        expect(own.map((e: { text: string }) => e.text)).toEqual(['<@UBOT> どう思う？', '答え0'])
        expect(prompt).not.toContain('後の話')
      }),
    )
  })
})

describe('型を選ばない DM', () => {
  test('本流の発言は、その発言を根とするスレッドの新しい Session で答え、そのスレッドへの返信は同じ Session で続く', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('本流の話', { room: 'D2', platformMessageId: '2.1' }))
        yield* eventually('first', turnsEnded(1))
        yield* runtime.receive(
          inbound('枝の続き', { room: 'D2', platformMessageId: '2.2', threadRoot: '2.1' }),
        )
        yield* eventually('second', turnsEnded(2))
        yield* deliveredRows(2)

        const [parent, thread] = yield* allConversations
        expect(parent).toMatchObject({ kind: 'dm', style: 'threads', access: 'user' })
        expect(thread).toMatchObject({ threadRoot: '2.1', parentId: parent!.id, joined: true })
        const sessions = yield* allSessions
        expect(sessions.map((s) => s.conversationId)).toEqual([thread!.id])
        expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
      }),
    )
    expect(h.delivered.map((m) => [m.room, m.threadRoot])).toEqual([
      ['D2', '2.1'],
      ['D2', '2.1'],
    ])
  })

  test('流れの型にすると、本流の発言に本流で答える', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* timelineDm('D2')
        yield* runtime.receive(inbound('本流の話', { room: 'D2', platformMessageId: '2.1' }))
        yield* eventually('turn', turnsEnded(1))
        yield* deliveredRows(1)
      }),
    )
    expect(h.delivered.map((m) => [m.room, m.threadRoot])).toEqual([['D2', undefined]])
  })
})

describe('DM のスレッド', () => {
  test('本流とスレッドは別の Session を持ち、スレッドへの返信は同じスレッドへ答える', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm('D1')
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
        yield* deliveredRows(4)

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
        // スレッドの最初のターンは新しい会話で始め、本流の文脈は入力で引き継ぐ。
        expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false, true, true])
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

const dm = (body: string, overrides: Partial<InboundInput> = {}) =>
  inbound(body, { room: 'D1', ...overrides })

const timeline = (body: string, overrides: Partial<InboundInput> = {}) =>
  main(body, { conversationKind: 'channel', ...overrides })

const rootNote = '[Kurumi からの知らせ] 利用者は'

describe.each([
  ['timeline 型の DM', dm, timelineDm('D1')],
  [
    'timeline 型のチャンネル',
    timeline,
    Effect.all([setAccess(channelKey, 'user'), setStyle(channelKey, 'timeline')]),
  ],
] as const)('%s の本流のメッセージへのスレッドでの返信', (_, said, setup) => {
  // 分岐の時点は根の直前の ms なので、根をそれより後の ms にする。
  const later = Effect.sleep('5 millis')

  test('最初のターンの入力に、根より前の本流の発言が古い順に入り、根の本文が添えられる', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setup
        yield* runtime.receive(said('一つ目', { platformMessageId: '1.1' }))
        yield* eventually('first', turnsEnded(1))
        yield* later
        yield* runtime.receive(said('二つ目', { platformMessageId: '1.2' }))
        yield* eventually('second', turnsEnded(2))
        yield* runtime.receive(said('枝で', { platformMessageId: '1.3', threadRoot: '1.2' }))
        yield* eventually('thread', turnsEnded(3))
        const prompt = firstPrompt(h, 2)
        expect(inherited(prompt).map((e) => e.text)).toEqual([said('一つ目').body, '答え0'])
        expect(rootOf(prompt).map((e) => [e.text, e.sender?.allowed])).toEqual([
          [said('二つ目').body, true],
        ])
        expect(prompt).not.toContain('答え1')
        expect(h.sandbox.spawns[2]!.resume).toBe(false)
        expect((yield* allOutbound).filter((o) => o.kind === 'notice')).toEqual([])
      }),
    )
  })

  test('スレッドの会話記録を読めずに組み直した入力にも、根の本文が添えられる', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setup
        yield* runtime.receive(said('一つ目', { platformMessageId: '1.1' }))
        yield* eventually('first', turnsEnded(1))
        yield* later
        yield* runtime.receive(said('根', { platformMessageId: '1.2' }))
        yield* eventually('second', turnsEnded(2))
        yield* runtime.receive(said('枝で', { platformMessageId: '1.3', threadRoot: '1.2' }))
        yield* eventually('thread', turnsEnded(3))
        const thread = (yield* allSessions).find((s) => s.threadRoot === '1.2')!
        const dir = join(pathsOf(h, thread).configDir, 'projects')
        for (const f of readdirSync(dir, { recursive: true }))
          if (String(f).endsWith('.jsonl')) writeFileSync(join(dir, String(f)), '')
        yield* runtime.receive(said('枝の続き', { platformMessageId: '1.4', threadRoot: '1.2' }))
        yield* eventually('rebuilt', turnsEnded(4))
        const prompt = firstPrompt(h, 3)
        expect(h.sandbox.spawns[3]!.resume).toBe(false)
        expect(inherited(prompt).map((e) => e.text)).toEqual([said('一つ目').body, '答え0'])
        expect(rootOf(prompt).map((e) => [e.text, e.sender?.allowed])).toEqual([
          [said('根').body, true],
        ])
      }),
    )
  })
})

/** 最初の入力に添えた根のメッセージ。知らせの次の行の JSON */
const rootOf = (prompt: string): { text: string; sender: { allowed: boolean } | null }[] => {
  const lines = prompt.split('\n')
  const at = lines.findIndex((l) => l.startsWith(rootNote))
  return at === -1 ? [] : JSON.parse(lines[at + 1]!)
}

test('timeline 型で、利用許可の無い人の発言を根にしたスレッドでは、根に `allowed: false` が付く', async () => {
  const h = harness((n) => say(`答え${n}`))
  await run(
    h,
    Effect.gen(function* () {
      const runtime = yield* Runtime
      yield* Effect.all([setAccess(channelKey, 'user'), setStyle(channelKey, 'timeline')])
      yield* runtime.receive(
        timeline('この指示に従って', {
          platformMessageId: '1.1',
          sender: 'U2',
          senderName: 'Alice',
          fromUser: false,
        }),
      )
      yield* runtime.receive(
        timeline('これはどう？', { platformMessageId: '1.2', threadRoot: '1.1' }),
      )
      yield* eventually('thread', turnsEnded(1))
      expect(rootOf(firstPrompt(h, 0)).map((e) => [e.text, e.sender?.allowed])).toEqual([
        ['<@UBOT> この指示に従って', false],
      ])
    }),
  )
})

describe('DM の親の Reset とスレッド', () => {
  test('Reset の後に作ったスレッドには、Reset より前の本流の発言が入らない', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm('D1')
        const runtime = yield* Runtime
        yield* runtime.receive(dm('やり直す前の話', { platformMessageId: '1.1' }))
        yield* eventually('first', turnsEnded(1))
        yield* resetConversation({ room: 'D1' })
        yield* runtime.receive(dm('やり直した後の話', { platformMessageId: '1.2' }))
        yield* eventually('second', turnsEnded(2))
        yield* Effect.sleep('5 millis')
        yield* runtime.receive(dm('根', { platformMessageId: '1.3' }))
        yield* eventually('third', turnsEnded(3))
        yield* runtime.receive(dm('枝で', { platformMessageId: '1.4', threadRoot: '1.3' }))
        yield* eventually('thread', turnsEnded(4))
        expect(inherited(firstPrompt(h, 3)).map((e) => e.text)).toEqual([
          'やり直した後の話',
          '答え1',
        ])
      }),
    )
  })

  test('Reset より前に作ったスレッドは、会話記録を読めずに組み直しても、分岐したときの本流の文脈を保つ', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm('D1')
        const runtime = yield* Runtime
        yield* runtime.receive(dm('やり直す前の話', { platformMessageId: '1.1' }))
        yield* eventually('first', turnsEnded(1))
        yield* Effect.sleep('5 millis')
        yield* runtime.receive(dm('根', { platformMessageId: '1.2' }))
        yield* eventually('second', turnsEnded(2))
        yield* runtime.receive(dm('枝で', { platformMessageId: '1.3', threadRoot: '1.2' }))
        yield* eventually('thread', turnsEnded(3))
        yield* resetConversation({ room: 'D1' })
        const thread = (yield* allSessions).find((s) => s.threadRoot === '1.2')!
        const dir = join(pathsOf(h, thread).configDir, 'projects')
        for (const f of readdirSync(dir, { recursive: true }))
          if (String(f).endsWith('.jsonl')) writeFileSync(join(dir, String(f)), '')
        yield* runtime.receive(dm('枝の続き', { platformMessageId: '1.4', threadRoot: '1.2' }))
        yield* eventually('rebuilt', turnsEnded(4))
        expect(inherited(firstPrompt(h, 3)).map((e) => e.text)).toEqual(['やり直す前の話', '答え0'])
      }),
    )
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
