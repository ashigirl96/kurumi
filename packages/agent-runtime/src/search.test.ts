import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { Effect } from 'effect'
import { z } from 'zod'

import { insertDigest } from './maintenance-store.ts'
import { type InboundInput, Runtime } from './runtime.ts'
import type { Hit } from './search.ts'
import { setAccess, setStyle } from './store.ts'
import type { Script } from './testing/fake-cli.ts'
import {
  type Harness,
  allConversations,
  allSessions,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  pathsOf,
  resetConversation,
  run,
  say,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const keyOf = (room: string, agent = 'test-agent') => ({ channel: 'chat', agent, room })

const TranscriptRow = z.object({
  message: z
    .object({
      content: z.union([
        z.string(),
        z.array(
          z.object({
            type: z.string(),
            is_error: z.boolean().optional(),
            content: z.array(z.object({ text: z.string() })).optional(),
          }),
        ),
      ]),
    })
    .optional(),
})

const hitsOf = (text: string) => z.custom<Hit[]>().parse(JSON.parse(text))

const toolResults = (h: Harness, sessionId: string) =>
  Effect.map(allSessions, (sessions) => {
    const { configDir } = pathsOf(
      h,
      sessions.find((s) => s.id === sessionId)!,
    )
    return readdirSync(join(configDir, 'projects'), { recursive: true })
      .filter((f) => String(f).endsWith('.jsonl'))
      .flatMap((f) =>
        readFileSync(join(configDir, 'projects', String(f)), 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .flatMap((line) => {
            const content = TranscriptRow.parse(JSON.parse(line)).message?.content
            return typeof content === 'string' ? [] : (content ?? [])
          }),
      )
      .filter((part) => part.type === 'tool_result')
      .map((part) => ({
        isError: part.is_error === true,
        text: (part.content ?? []).map((c) => c.text).join(''),
      }))
  })

const room = (name: string, body: string, agent = 'test-agent') =>
  inbound(body, {
    room: name,
    agent,
    conversationKind: name === 'dm' ? 'dm' : 'channel',
    conversationName: name,
    mentioned: true,
  })

const tool = (name: string, input: Record<string, unknown>): Script => ({
  first: {
    steps: [
      { kind: 'tool', name: `mcp__kurumi__${name}`, input },
      { kind: 'say', text: '調べた' },
    ],
  },
})

const setup = () => {
  let script: Script = say('はい')
  const h = harness(() => script)
  return { h, use: (next: Script) => void (script = next) }
}

const userTexts = (hits: readonly Hit[], contains: string) =>
  hits
    .filter((hit) => hit.from === 'user' && hit.text.includes(contains))
    .map((hit) => hit.text)
    .toSorted()

const notesFoundIn = (h: Harness, r: string) =>
  Effect.gen(function* () {
    const session = (yield* allSessions).find((s) => s.room === r)!
    const result = (yield* toolResults(h, session.id)).at(-1)!
    expect(result.isError).toBe(false)
    return hitsOf(result.text).filter((hit) => hit.text.includes('-note'))
  })

describe('会話をまたぐ参照', () => {
  test('見える範囲は、引く側の親の会話の今の利用許可で分かれ、別の Agent の会話は見えない', async () => {
    const { h, use } = setup()
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        for (const r of ['U', 'E1', 'E2']) {
          yield* setAccess(keyOf(r), r === 'U' ? 'user' : 'everyone')
          yield* setStyle(keyOf(r), 'timeline')
        }
        for (const m of [
          room('dm', '秘密の計画 alpha-plan'),
          room('U', '利用者のみ bravo-plan'),
          room('E1', '全員の部屋1 charlie-plan'),
          room('E2', '全員の部屋2 delta-plan'),
          room('dm', '別の Agent の echo-plan', 'a'),
        ])
          yield* runtime.receive(m)
        yield* eventually('seeded', turnsEnded(5))

        let turns = 5
        const search = (from: string, query: string) =>
          Effect.gen(function* () {
            use(tool('search_conversations', { query }))
            yield* runtime.receive(room(from, `${query} を探して`))
            turns += 1
            yield* eventually('probed', turnsEnded(turns))
            const sessions = (yield* allSessions).filter(
              (s) => s.room === from && s.agent === 'test-agent',
            )
            const result = (yield* toolResults(h, sessions.at(-1)!.id)).at(-1)
            expect(result!.isError).toBe(false)
            return userTexts(hitsOf(result!.text), '-')
          })

        const everything = [
          '全員の部屋1 charlie-plan',
          '全員の部屋2 delta-plan',
          '利用者のみ bravo-plan',
          '秘密の計画 alpha-plan',
        ].toSorted()
        // 利用者のみの会話（DM も）からは、その Agent のすべての会話が見える。
        expect(yield* search('dm', 'plan')).toEqual(everything)
        expect(yield* search('U', 'plan')).toEqual(everything)
        // 全員の会話からは、同じ親の会話の中だけ。
        expect(yield* search('E1', 'plan')).toEqual(['全員の部屋1 charlie-plan'])
        // 引く側の今の利用許可に従う。
        yield* setAccess(keyOf('E1'), 'user')
        expect(yield* search('E1', 'plan')).toEqual(everything)
        yield* setAccess(keyOf('E1'), 'everyone')
        expect(yield* search('E1', 'plan')).toEqual(['全員の部屋1 charlie-plan'])
        // 別の Agent の会話は、どこからも見えない。
        expect(yield* search('dm', 'echo')).toEqual([])
      }),
    )
  })

  test('3 文字未満の日本語の語も見つかり、MATCH の構文と LIKE の記号は文字として探す', async () => {
    const { h, use } = setup()
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(room('dm', '予算の計画を決めた 進捗 50% 完了'))
        yield* eventually('seeded one', turnsEnded(1))
        yield* runtime.receive(room('dm', '別の話 進捗 50 完了 a b'))
        yield* eventually('seeded two', turnsEnded(2))
        let turns = 2
        const search = (query: string) =>
          Effect.gen(function* () {
            use(tool('search_conversations', { query }))
            yield* runtime.receive(room('dm', '探して'))
            turns += 1
            yield* eventually('probed', turnsEnded(turns))
            const sessions = yield* allSessions
            const result = (yield* toolResults(h, sessions.at(-1)!.id)).at(-1)
            expect(result!.isError).toBe(false)
            return userTexts(hitsOf(result!.text), '進捗')
          })
        expect(yield* search('計画')).toEqual(['予算の計画を決めた 進捗 50% 完了'])
        expect(yield* search('0%')).toEqual(['予算の計画を決めた 進捗 50% 完了'])
        expect(yield* search('a_')).toEqual([])
        expect(yield* search('"計画を" OR NEAR(a')).toEqual([])
        expect(yield* search('計画を "')).toEqual([])
      }),
    )
  })

  test('threads 型の本流に残した発言は、親の会話の受信として引け、許されない人の発言は allowed: false で、ほかの全員の部屋からは見えない', async () => {
    const { h, use } = setup()
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('T'), 'user')
        yield* setStyle(keyOf('T'), 'threads')
        yield* setAccess(keyOf('E'), 'everyone')
        yield* setStyle(keyOf('E'), 'timeline')
        const main = (body: string, overrides: Partial<InboundInput> = {}) =>
          runtime.receive({ ...room('T', body), mentioned: false, ...overrides })
        expect(yield* main('本流の決めごと kilo-note')).toBe('stored')
        expect(
          yield* main('同僚の案 lima-note', { sender: 'U2', senderName: 'Alice', fromUser: false }),
        ).toBe('stored')

        use(tool('search_conversations', { query: 'note' }))
        yield* runtime.receive(room('T', 'note を探して'))
        yield* runtime.receive(room('E', 'note を探して'))
        yield* eventually('probed', turnsEnded(2))
        const conversations = yield* allConversations
        const parent = conversations.find((c) => c.room === 'T' && c.threadRoot === '')!
        expect(
          (yield* notesFoundIn(h, 'T'))
            .toSorted((a, b) => a.text.localeCompare(b.text))
            .map((hit) => [hit.text, hit.allowed, hit.conversation.id]),
        ).toEqual([
          ['同僚の案 lima-note', false, parent.id],
          ['本流の決めごと kilo-note', true, parent.id],
        ])
        expect(yield* notesFoundIn(h, 'E')).toEqual([])
      }),
    )
  })

  test('Digest が無くても最新の History が引け、やり直しより前の History と Digest も読め、スレッドは親の会話と同じ範囲に入る', async () => {
    const { h, use } = setup()
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        for (const r of ['E1', 'E2']) {
          yield* setAccess(keyOf(r), 'everyone')
          yield* setStyle(keyOf(r), 'timeline')
        }
        yield* runtime.receive(room('dm', 'やり直し前の話 zulu-topic'))
        yield* runtime.receive(room('E1', '全員の本流 yankee-topic'))
        yield* runtime.receive(room('E2', '別の部屋 uniform-topic'))
        yield* eventually('seeded', turnsEnded(3))
        const [dmTurn] = yield* allTurns
        const dm = (yield* allConversations).find((c) => c.room === 'dm')!
        yield* insertDigest({
          turnId: dmTurn!.id,
          conversationId: dm.id,
          afterReset: 0,
          headline: '旧い要約',
          body: '決定事項 whiskey-decision',
        })
        yield* resetConversation({ room: 'dm' })
        yield* runtime.receive(room('dm', 'やり直し後の話 victor-topic'))
        yield* eventually('after reset', turnsEnded(4))
        yield* runtime.receive({ ...room('E1', 'スレッドの話 xray-topic'), threadRoot: 't1' })
        yield* eventually('thread', turnsEnded(5))

        let turns = 5
        const call = (
          from: string,
          name: string,
          input: Record<string, unknown>,
          threadRoot?: string,
        ) =>
          Effect.gen(function* () {
            use(tool(name, input))
            yield* runtime.receive({ ...room(from, '呼ぶ'), ...(threadRoot ? { threadRoot } : {}) })
            turns += 1
            yield* eventually('called', turnsEnded(turns))
            const sessions = (yield* allSessions).filter(
              (s) => s.room === from && s.threadRoot === (threadRoot ?? ''),
            )
            const result = (yield* toolResults(h, sessions.at(-1)!.id)).at(-1)
            return {
              isError: result!.isError,
              hits: result!.isError ? [] : hitsOf(result!.text),
            }
          })

        // Digest の無い会話の、最新の発言も引ける。
        const latest = yield* call('E1', 'search_conversations', { query: 'yankee-topic' })
        expect(latest.hits.map((x) => x.source)).toEqual(['history'])
        // やり直しより前の History と Digest も引ける。
        const before = yield* call('dm', 'search_conversations', { query: 'zulu-topic' })
        expect(before.hits.map((x) => [x.source, x.afterReset])).toEqual([['history', 0]])
        const found = yield* call('dm', 'search_conversations', { query: 'whiskey-decision' })
        expect(found.hits.map((x) => [x.source, x.version, x.afterReset])).toEqual([
          ['digest', 1, 0],
        ])
        const digest = yield* call('dm', 'read_conversation', {
          conversation: dm.id,
          kind: 'digest',
        })
        expect(digest.hits[0]).toMatchObject({ source: 'digest', version: 1 })
        const history = yield* call('dm', 'read_conversation', {
          conversation: dm.id,
          kind: 'history',
        })
        expect(history.hits.map((x) => x.text)).toContain('やり直し前の話 zulu-topic')
        // スレッドからは、同じ親の会話の本流とスレッドが見え、ほかの部屋は見えない。
        const fromThread = yield* call('E1', 'search_conversations', { query: 'topic' }, 't1')
        expect(userTexts(fromThread.hits, 'topic')).toEqual([
          'スレッドの話 xray-topic',
          '全員の本流 yankee-topic',
        ])
        // 見えない会話は読めない。
        const hidden = yield* call('E1', 'read_conversation', {
          conversation: dm.id,
          kind: 'history',
        })
        expect(hidden.isError).toBe(true)
      }),
    )
  })
})
