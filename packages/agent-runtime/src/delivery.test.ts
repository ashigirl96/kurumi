import { afterEach, describe, expect, test } from 'bun:test'

import { Effect } from 'effect'
import { z } from 'zod'

import { type EarlierMessage, type InboundInput, Runtime } from './runtime.ts'
import {
  type Access,
  assignInboundToRunningTurn,
  createTurn,
  ensureParent,
  insertSession,
  setAccess,
  setStyle,
  storeInbound,
  transitionTurn,
} from './store.ts'
import {
  type Harness,
  allConversations,
  allInbound,
  allSessions,
  allTurns,
  deliveredRows,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  onSharedDb,
  parked,
  resetConversation,
  run,
  say,
  stopConversation,
  turnsEnded,
} from './testing/harness.ts'
import { interruptUnassignedInbound } from './turn/control-store.ts'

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

const Prompt = z.object({
  text: z.string(),
  humans: z.number(),
  sender: z.object({ allowed: z.boolean() }),
})
const UserLine = z.object({
  type: z.literal('user'),
  message: z.object({ content: z.string() }),
})

/** CLI に届いた入力を、1 回の入力ごとに、その中の発言の並びで返す */
const prompts = (h: Harness, n = 0) =>
  h.sandbox.received(n).flatMap((line) => {
    const parsed = UserLine.safeParse(line)
    return parsed.success
      ? [
          parsed.data.message.content
            .split('\n\n')
            // 前のターンの中断の知らせは発言ではない。
            .filter((piece) => piece.startsWith('{'))
            .map((json) => Prompt.parse(JSON.parse(json))),
        ]
      : []
  })

/** 発言の本文と、送り手が許されているか */
const received = (h: Harness, n = 0) =>
  prompts(h, n).map((line) => line.map((p) => [p.text, p.sender.allowed] as const))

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
        yield* deliveredRows(1)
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
  test('本流では、メンションの無い発言と許されない人の発言を、エージェントを起こさずに親の会話の履歴に残し、メンションはその発言を根とするスレッドで答える', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'threads')
        expect(yield* runtime.receive(said('雑談', { platformMessageId: '1.1' }))).toBe('stored')
        expect(
          yield* runtime.receive(said('彼の雑談', { ...colleague, platformMessageId: '1.2' })),
        ).toBe('stored')
        expect(
          yield* runtime.receive(asked('調べて', { ...colleague, platformMessageId: '1.3' })),
        ).toBe('stored')
        yield* Effect.sleep('100 millis')
        expect(yield* allTurns).toEqual([])
        expect(yield* allSessions).toEqual([])
        const [parent] = yield* allConversations
        expect(parent!.threadRoot).toBe('')
        expect(
          (yield* allInbound).map((m) => [m.conversationId, m.body, m.fromUser, m.wakes]),
        ).toEqual([
          [parent!.id, '雑談', true, false],
          [parent!.id, '彼の雑談', false, false],
          [parent!.id, '<@UBOT> 調べて', false, false],
        ])

        expect(yield* runtime.receive(asked('まとめて', { platformMessageId: '1.4' }))).toBe(
          'stored',
        )
        yield* eventually('answered', turnsEnded(1))
        yield* deliveredRows(1)
        const thread = (yield* allConversations).find((c) => c.threadRoot === '1.4')
        expect(thread).toMatchObject({ parentId: parent!.id, createdBy: 'mention' })
        expect((yield* allSessions).map((s) => s.conversationId)).toEqual([thread!.id])
      }),
    )
    expect(received(h)).toEqual([[['<@UBOT> まとめて', true]]])
    expect(h.delivered.map((m) => m.threadRoot)).toEqual(['1.4'])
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
        yield* deliveredRows(2)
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

  test('許可の無い部屋では、メンションの無い発言を保存せず、メンションには利用許可の依頼を出す', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        for (const style of ['timeline', 'threads'] as const) {
          yield* setStyle(key, style)
          expect(yield* runtime.receive(said('雑談'))).toBe('ignored')
          expect(yield* runtime.receive(said('雑談', colleague))).toBe('ignored')
          expect(yield* runtime.receive(asked('調べて', colleague))).toBe('access-requested')
          expect(yield* runtime.receive(asked('調べて'))).toBe('access-requested')
        }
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

  test('押し込む受信が割り当てられなかったときは、一緒に渡す残しただけの発言も割り当てない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const parent = yield* ensureParent({ ...key, kind: 'channel', name: 'general' })
        yield* setAccess(key, 'user')
        yield* insertSession({ id: 's1', conversationId: parent.id, status: 'active' })
        const store = (body: string, wakes: boolean) =>
          storeInbound({
            conversationId: parent.id,
            platformMessageId: body,
            sender: wakes ? 'user' : 'U2',
            senderName: wakes ? '利用者' : 'Alice',
            fromUser: wakes,
            mentioned: false,
            body,
            receivedAt: new Date(0),
            wakes,
          }).pipe(Effect.map((row) => row!.id))
        const turnId = yield* createTurn({
          sessionId: 's1',
          inboundIds: [yield* store('今', true)],
        })
        yield* transitionTurn(turnId, 'queued', 'running')

        const kept = yield* store('残しただけ', false)
        const cancelled = yield* store('取り消された', true)
        yield* interruptUnassignedInbound({ conversationId: parent.id })
        expect(yield* assignInboundToRunningTurn(cancelled, [kept], turnId)).toEqual([])
        expect(yield* waiting).toEqual([['残しただけ', false]])

        const pushed = yield* store('押し込む', true)
        expect(
          (yield* assignInboundToRunningTurn(pushed, [kept], turnId)).toSorted((a, b) => a - b),
        ).toEqual([kept, pushed])
        expect(yield* waiting).toEqual([])
      }),
    )
  })

  test.each(['停止', '利用許可を下げる', 'CLI の異常終了'] as const)(
    '押し込みがモデルに読まれずに閉じたとき（%s）、一緒に割り当てた残しただけの発言は取り消されず、次に起こす受信と同じ束で渡る',
    async (via) => {
      const h = harness((n) =>
        n === 0
          ? {
              first: {
                steps: [
                  { kind: 'park', name: 'hold' },
                  { kind: 'crash', code: 1 },
                ],
              },
            }
          : say('はい'),
      )
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* open('user', 'timeline')
          yield* runtime.receive(said('作業して'))
          yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
          yield* runtime.receive(said('彼の案です', colleague))
          yield* runtime.receive(said('そういえば'))
          yield* eventually(
            'pushed',
            Effect.sync(() => received(h).length === 2),
          )

          if (via === '停止') yield* stopConversation({ room: 'C1' })
          else if (via === '利用許可を下げる') yield* setAccess(key, undefined)
          else h.sandbox.gate(0).release('hold')
          yield* eventually(
            'interrupted',
            Effect.map(allTurns, (rows) => rows[0]?.state === 'interrupted'),
          )
          expect(yield* waiting).toEqual([['彼の案です', false]])

          yield* setAccess(key, 'user')
          yield* runtime.receive(said('彼の案をどう思う？'))
          yield* eventually(
            'second turn completed',
            Effect.map(allTurns, (rows) => rows.length === 2 && rows[1]?.state === 'completed'),
          )
          expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
            ['作業して', 'interrupted'],
            ['彼の案です', 'answered'],
            ['そういえば', 'interrupted'],
            ['彼の案をどう思う？', 'answered'],
          ])
        }),
      )
      expect(received(h, 1)).toEqual([
        [
          ['彼の案です', false],
          ['彼の案をどう思う？', true],
        ],
      ])
    },
  )

  test('押し込みが取り消されたままターンが答え終わったときも、一緒に割り当てた残しただけの発言は、次の束へ戻る', async () => {
    const h = harness(() => ({
      first: {
        steps: [
          { kind: 'park', name: 'hold' },
          { kind: 'cancelQueued' },
          { kind: 'say', text: 'はい' },
        ],
      },
    }))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'timeline')
        yield* runtime.receive(said('作業して'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(said('彼の案です', colleague))
        yield* runtime.receive(said('そういえば'))
        yield* eventually(
          'pushed',
          Effect.sync(() => received(h).length === 2),
        )
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
          ['作業して', 'answered'],
          ['彼の案です', null],
          ['そういえば', 'interrupted'],
        ])
      }),
    )
  })

  test.each(['最初の束', '押し込みの束'] as const)(
    'Host の停止でターンが閉じたとき（%s）、そこに割り当てた残しただけの発言は、次に起こす受信と同じ束で渡る',
    async (bundle) => {
      const h = harness((n) => (n === 0 ? parked() : say('はい')))
      await onSharedDb(h, (boot, db) =>
        Effect.gen(function* () {
          yield* boot(
            Effect.gen(function* () {
              const runtime = yield* Runtime
              yield* open('user', 'timeline')
              if (bundle === '最初の束') yield* runtime.receive(said('彼の案です', colleague))
              yield* runtime.receive(said('作業して'))
              yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
              if (bundle === '押し込みの束') {
                yield* runtime.receive(said('彼の案です', colleague))
                yield* runtime.receive(said('そういえば'))
                yield* eventually(
                  'pushed',
                  Effect.sync(() => received(h).length === 2),
                )
              }
            }),
          )
          expect(
            (yield* allTurns.pipe(Effect.provide(db))).map((t) => [t.state, t.endReason]),
          ).toEqual([['interrupted', 'host_stopped']])
          expect(yield* waiting.pipe(Effect.provide(db))).toEqual([['彼の案です', false]])

          yield* boot(
            Effect.gen(function* () {
              const runtime = yield* Runtime
              yield* runtime.receive(said('彼の案をどう思う？'))
              yield* eventually(
                'second turn completed',
                Effect.map(allTurns, (rows) => rows.length === 2 && rows[1]?.state === 'completed'),
              )
              expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual(
                bundle === '最初の束'
                  ? [
                      ['彼の案です', 'answered'],
                      ['作業して', 'interrupted'],
                      ['彼の案をどう思う？', 'answered'],
                    ]
                  : [
                      ['作業して', 'interrupted'],
                      ['彼の案です', 'answered'],
                      ['そういえば', 'interrupted'],
                      ['彼の案をどう思う？', 'answered'],
                    ],
              )
            }),
          )
        }),
      )
      expect(received(h, 1)).toEqual([
        [
          ['彼の案です', false],
          ['彼の案をどう思う？', true],
        ],
      ])
    },
  )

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
        yield* resetConversation({ room: 'C1' })
        yield* Effect.sleep('100 millis')
        expect((yield* allTurns).filter((t) => t.maintenance === null)).toHaveLength(1)
        expect((yield* allSessions).filter((s) => s.status === 'active')).toHaveLength(1)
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
        yield* stopConversation({ room: 'C1' })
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

        expect(yield* runtime.receive(said('本流の雑談'))).toBe('stored')
        yield* setStyle(key, 'timeline')
        expect(yield* runtime.receive(said('本流の話'))).toBe('stored')
        yield* eventually('answered in the main stream', turnsEnded(2))
        yield* setStyle(key, 'threads')
        expect(yield* runtime.receive(said('また雑談'))).toBe('stored')
        yield* Effect.sleep('100 millis')
        expect(yield* allTurns).toHaveLength(2)

        expect(yield* allConversations).toEqual(before.conversations)
        expect((yield* allSessions).slice(0, 1)).toEqual(before.sessions)
        expect((yield* allInbound).slice(0, 1)).toEqual(before.inbound)
      }),
    )
    // threads 型の間に本流に残した発言は、timeline 型にした後の最初のターンに一緒に渡る。
    expect(received(h, 1)).toEqual([
      [
        ['本流の雑談', true],
        ['本流の話', true],
      ],
    ])
  })
})

const earlierMessage = (id: string, sender: string, body: string): EarlierMessage => ({
  platformMessageId: id,
  sender,
  senderName: sender === 'user' ? '利用者' : 'Alice',
  fromUser: sender === 'user',
  mentioned: false,
  body,
  receivedAt: new Date(1000),
})

const reading = (...messages: EarlierMessage[]) => {
  const calls = { count: 0 }
  return {
    calls,
    earlierInThread: Effect.sync(() => {
      calls.count += 1
      return messages
    }),
  }
}

describe('スレッドに加わる前の発言', () => {
  test('加わるとき会話履歴に残り、最初のターンで、メンションの手前に、それぞれの送り手が許されているかと一緒に渡る', async () => {
    const h = harness(() => say('はい'))
    const earlier = reading(
      earlierMessage('1.1', 'U2', '根の発言'),
      earlierMessage('1.2', 'user', '利用者の先の発言'),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'threads')
        yield* runtime.receive(
          asked('見て', { ...earlier, platformMessageId: '1.3', threadRoot: '1.1' }),
        )
        yield* eventually('turn completed', turnsEnded(1))
        const thread = (yield* allConversations).find((c) => c.threadRoot === '1.1')
        expect(
          (yield* allInbound).map((m) => [
            m.conversationId,
            m.platformMessageId,
            m.wakes,
            m.outcome,
          ]),
        ).toEqual([
          [thread!.id, '1.1', false, 'answered'],
          [thread!.id, '1.2', false, 'answered'],
          [thread!.id, '1.3', true, 'answered'],
        ])
      }),
    )
    expect(received(h)).toEqual([
      [
        ['根の発言', false],
        ['利用者の先の発言', true],
        ['<@UBOT> 見て', true],
      ],
    ])
    expect(prompts(h)[0]!.map((p) => p.humans)).toEqual([2, 2, 2])
  })

  test('加わる途中に届いたメンションの無い発言は、加わったスレッドの発言として届き、捨てられない', async () => {
    const h = harness(() => say('はい'))
    const slow = {
      earlierInThread: Effect.sleep('300 millis').pipe(
        Effect.as([earlierMessage('1.1', 'U2', '根の発言')]),
      ),
    }
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'threads')
        const [joining, following] = yield* Effect.all(
          [
            runtime.receive(
              asked('見て', { ...slow, platformMessageId: '1.2', threadRoot: '1.1' }),
            ),
            Effect.sleep('50 millis').pipe(
              Effect.andThen(
                runtime.receive(
                  said('このログです', { platformMessageId: '1.3', threadRoot: '1.1' }),
                ),
              ),
            ),
          ],
          { concurrency: 'unbounded' },
        )
        expect([joining, following]).toEqual(['stored', 'stored'])
        yield* eventually(
          'all answered',
          Effect.map(
            allInbound,
            (rows) => rows.length === 3 && rows.every((m) => m.outcome === 'answered'),
          ),
        )
        expect((yield* allInbound).map((m) => [m.platformMessageId, m.wakes, m.outcome])).toEqual([
          ['1.1', false, 'answered'],
          ['1.2', true, 'answered'],
          ['1.3', true, 'answered'],
        ])
        expect(new Set((yield* allInbound).map((m) => m.conversationId)).size).toBe(1)
      }),
    )
    expect(
      received(h)
        .flat()
        .map(([body]) => body),
    ).toEqual(['根の発言', '<@UBOT> 見て', 'このログです'])
  })

  test('読むのは、threads 型のスレッドに初めて加わるときの 1 回だけである', async () => {
    const h = harness(() => say('はい'))
    const early = reading(earlierMessage('1.1', 'U2', '根の発言'))
    const never = reading(earlierMessage('9.1', 'U2', '読まない'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* open('user', 'threads')
        yield* runtime.receive(
          asked('見て', { ...early, platformMessageId: '1.2', threadRoot: '1.1' }),
        )
        yield* eventually('joined', turnsEnded(1))
        yield* runtime.receive(
          asked('もう一度', { ...early, platformMessageId: '1.3', threadRoot: '1.1' }),
        )
        yield* eventually('answered', turnsEnded(2))
        expect(early.calls.count).toBe(1)

        yield* runtime.receive(asked('本流で', { ...never, platformMessageId: '2.1' }))
        yield* eventually('main stream mention', turnsEnded(3))

        yield* setStyle(key, 'timeline')
        yield* runtime.receive(
          said('枝の話', { ...never, platformMessageId: '3.2', threadRoot: '3.1' }),
        )
        yield* eventually('timeline thread', turnsEnded(4))
        expect(never.calls.count).toBe(0)
      }),
    )
  })
})
