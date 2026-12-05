import { afterEach, describe, expect, test } from 'bun:test'

import { Deferred, Effect } from 'effect'

import { type InboundInput, Runtime } from '../runtime.ts'
import {
  createTurn,
  ensureThread,
  insertSession,
  setAccess,
  setStyle,
  toConversation,
} from '../store.ts'
import type { Script } from '../testing/fake-cli.ts'
import {
  type Harness,
  allConversations,
  allInbound,
  allSessions,
  allTurns,
  deliveredRows,
  disposeSandboxes,
  eventually,
  firstPrompt,
  harness,
  deliverAndRecord,
  timelineDm,
  inbound,
  inherited,
  onSharedDb,
  parked,
  run,
  say,
  stopAgent,
  stopConversation,
  turnsEnded,
} from '../testing/harness.ts'

afterEach(disposeSandboxes)

const branch = (handoff: string) =>
  ({ kind: 'tool', name: 'mcp__kurumi__branch', input: { handoff } }) as const

const branching = (handoff = '調査を続ける'): Script => ({
  first: { steps: [branch(handoff), { kind: 'say', text: 'スレッドで続けます' }] },
})

const turnScripts =
  (special: Record<number, Script>) =>
  (n: number): Script =>
    special[n] ?? say(`答え${n}`)

const promptOf = (h: Harness, n: number) => JSON.stringify(h.sandbox.received(n))

const finalsDelivered = (h: Harness, count: number) =>
  Effect.sync(() => h.delivered.filter((m) => m.kind === 'final').length >= count)

describe('エージェントが決める分岐', () => {
  test('親のターンが終わると、利用者の発言の下のスレッドで、子の最初のターンが Handoff を入力に 1 回動く', async () => {
    const h = harness(turnScripts({ 0: branching() }))
    const root = inbound('長い作業をお願い')
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(root)
        yield* eventually('child turn', turnsEnded(2))
        yield* eventually('delivered', finalsDelivered(h, 2))

        const [parent, child] = yield* allSessions
        expect(child!.threadRoot).toBe(root.platformMessageId)
        expect(child!.branch).toEqual({
          parentId: parent!.conversationId,
          parentResets: 0,
          until: (yield* allTurns)[0]!.endedAt!.getTime(),
          handoff: '調査を続ける',
        })
        const threads = (yield* allConversations).filter((c) => c.parentId !== null)
        expect(threads.map((c) => [c.threadRoot, c.createdBy, c.joined])).toEqual([
          [root.platformMessageId, 'agent', true],
        ])
        // Handoff は利用者の受信メッセージとして残さない。
        expect((yield* allInbound).map((m) => m.body)).toEqual(['長い作業をお願い'])
        expect(promptOf(h, 1)).toContain('調査を続ける')
        // 分岐を決めたターンの受信と送信は、子の最初の入力に本流の文脈として入る。
        expect(inherited(firstPrompt(h, 1)).map((e) => e.text)).toEqual([
          '長い作業をお願い',
          'スレッドで続けます',
        ])
        expect(h.sandbox.spawns[1]!.resume).toBe(false)
        // 根は引き継いだ発言の中にあるので、別に添えない。
        expect(firstPrompt(h, 1)).not.toContain('本流のメッセージにスレッドで返信しました')
      }),
    )
    expect(h.delivered.map((m) => [m.kind, m.body, m.threadRoot])).toEqual([
      ['final', 'スレッドで続けます', undefined],
      ['final', '答え1', root.platformMessageId],
    ])
  })

  test('親の返事がまだ届いていなくても、子の最初の入力に、分岐を決めたターンの返事が入る', async () => {
    const delivered: string[] = []
    const parentReply = Effect.runSync(Deferred.make<void>())
    const h = harness(turnScripts({ 0: branching() }), {
      deliver: deliverAndRecord((m) =>
        (m.threadRoot === undefined ? Deferred.await(parentReply) : Effect.void).pipe(
          Effect.andThen(Effect.sync(() => void delivered.push(m.body))),
          Effect.as([`${m.id}.000100`]),
        ),
      ),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        yield* (yield* Runtime).receive(inbound('長い作業をお願い'))
        yield* eventually('child turn', turnsEnded(2))
        expect(delivered).not.toContain('スレッドで続けます')
        expect(inherited(firstPrompt(h, 1)).map((e) => e.text)).toEqual([
          '長い作業をお願い',
          'スレッドで続けます',
        ])
        yield* Deferred.succeed(parentReply, undefined)
        yield* eventually(
          'parent reply',
          Effect.sync(() => delivered.includes('スレッドで続けます')),
        )
      }),
    )
  })

  test('分岐を決めたターンの後、子の最初のターンより前に本流に書いた発言は、子の最初の入力に入らない', async () => {
    const h = harness(
      turnScripts({
        0: {
          first: {
            steps: [
              branch('調査を続ける'),
              { kind: 'park', name: 'hold' },
              { kind: 'say', text: 'スレッドで続けます' },
            ],
          },
        },
        1: parked(),
      }),
      { maxConcurrentTurns: 1 },
    )
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業をお願い'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        // 枠は待った順に渡るので、別の部屋のターンが、子の最初のターンより先に枠を握る。
        yield* runtime.receive(inbound('別の部屋の話', { room: 'r2' }))
        yield* Effect.sleep('50 millis')
        h.sandbox.gate(0).release('hold')
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
        yield* runtime.receive(inbound('分岐の後の本流の話'))
        yield* Effect.sleep('50 millis')
        h.sandbox.gate(1).release('hold')
        yield* eventually('all turns', turnsEnded(4))
      }),
    )
    expect(promptOf(h, 2)).toContain('調査を続ける')
    expect(inherited(firstPrompt(h, 2)).map((e) => e.text)).toEqual([
      '長い作業をお願い',
      'スレッドで続けます',
    ])
    expect(promptOf(h, 2)).not.toContain('分岐の後の本流の話')
    expect(promptOf(h, 3)).toContain('分岐の後の本流の話')
  })

  test('親のターンが正常に終わらなければ、分岐しない', async () => {
    const h = harness(() => ({
      first: { steps: [branch('調査を続ける')], finish: { isError: true } },
    }))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業をお願い'))
        yield* eventually(
          'failed',
          Effect.map(allTurns, (rows) => rows.length === 1 && rows[0]?.state === 'failed'),
        )
        yield* Effect.sleep('100 millis')
        expect(yield* allSessions).toHaveLength(1)
        expect((yield* allConversations).filter((c) => c.parentId !== null)).toEqual([])
        expect(yield* allTurns).toHaveLength(1)
      }),
    )
  })

  test('スレッドの中では分岐できず、道具が理由を返して、スレッドで続ける', async () => {
    const h = harness(turnScripts({ 0: branching(), 1: branching('さらに分ける') }))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業をお願い'))
        yield* eventually('child turn', turnsEnded(2))
        yield* Effect.sleep('100 millis')
        yield* deliveredRows(2)
        expect(yield* allSessions).toHaveLength(2)
        expect((yield* allConversations).filter((c) => c.parentId !== null)).toHaveLength(1)
        expect(yield* allTurns).toHaveLength(2)
      }),
    )
    expect(h.delivered.map((m) => m.body)).toEqual(['スレッドで続けます', 'スレッドで続けます'])
  })

  test('1 回のターンで何度呼んでも、スレッドと子の最初のターンは 1 つ', async () => {
    const h = harness(
      turnScripts({
        0: {
          first: {
            steps: [
              branch('最初の引き継ぎ'),
              { kind: 'parallel', tools: [branch('二つ目'), branch('三つ目')] },
              { kind: 'say', text: 'スレッドで続けます' },
            ],
          },
        },
      }),
    )
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業をお願い'))
        yield* eventually('child turn', turnsEnded(2))
        yield* Effect.sleep('100 millis')
        const sessions = yield* allSessions
        expect(sessions).toHaveLength(2)
        expect(sessions[1]!.branch?.handoff).toBe('最初の引き継ぎ')
        expect(yield* allTurns).toHaveLength(2)
      }),
    )
  })

  describe('障害から戻っても、子の最初のターンは 2 度動かない', () => {
    test('子のターンが動いている途中でホストが止まっても、戻ったときにやり直さず、次に利用者が書いたターンにも Handoff を添えない', async () => {
      const h = harness(turnScripts({ 0: branching(), 1: parked() }))
      const root = inbound('長い作業をお願い')
      await onSharedDb(h, (boot, db) =>
        Effect.gen(function* () {
          yield* boot(timelineDm())
          yield* boot(
            Effect.gen(function* () {
              const runtime = yield* Runtime
              yield* runtime.receive(root)
              yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
              // CLI が hold に着いた合図は、Host が CLI の最初の出力を読んで開始と会話の id を書くより先に届くことがある。
              yield* eventually(
                'child turn executing',
                Effect.map(allTurns, (rows) => rows[1]?.startedAt != null),
              )
              yield* eventually(
                'child conversation id',
                Effect.map(allSessions, (rows) => rows[1]?.claudeSessionId != null),
              )
            }),
          )
          yield* boot(Effect.sleep('300 millis'))
          yield* boot(Effect.sleep('200 millis'))
          const turns = yield* allTurns.pipe(Effect.provide(db))
          expect(turns.map((t) => [t.state, t.endReason])).toEqual([
            ['completed', null],
            ['interrupted', 'host_stopped'],
          ])
          yield* boot(
            Effect.gen(function* () {
              const runtime = yield* Runtime
              yield* runtime.receive(
                inbound('スレッドで続けて', { threadRoot: root.platformMessageId }),
              )
              yield* eventually(
                'thread turn',
                Effect.map(allTurns, (rows) => rows[2]?.state === 'completed'),
              )
            }),
          )
        }),
      )
      expect(h.sandbox.spawns).toHaveLength(3)
      expect(promptOf(h, 2)).toContain('スレッドで続けて')
      expect(promptOf(h, 2)).not.toContain('調査を続ける')
      // 止まった最初のターンの会話記録を続けるので、本流の文脈を入れ直さない。
      expect(h.sandbox.spawns[2]!.resume).toBe(true)
      expect(inherited(firstPrompt(h, 1))).not.toEqual([])
      expect(inherited(firstPrompt(h, 2))).toEqual([])
    })

    test.each([
      ['子のターンがまだ無い', false],
      ['子のターンの行はあるが、CLI の出力を受ける前に止まった', true],
    ])('親が終わり、%s状態からは、戻ったときに 1 回だけ動く', async (_, withTurnRow) => {
      const h = harness(turnScripts({}))
      const seeded = await onSharedDb(h, (boot, db) =>
        Effect.gen(function* () {
          const root = inbound('長い作業をお願い')
          yield* boot(timelineDm())
          yield* boot(
            Effect.gen(function* () {
              const runtime = yield* Runtime
              yield* runtime.receive(root)
              yield* eventually('parent', turnsEnded(1))
              yield* Effect.sleep('5 millis')
              yield* runtime.receive(inbound('分岐の後の本流の話'))
              yield* eventually('parent again', turnsEnded(2))
            }),
          )
          yield* Effect.gen(function* () {
            const childId = yield* seedAwaitingChild(root, '戻ってから始める')
            if (withTurnRow) yield* createTurn({ sessionId: childId, inboundIds: [] })
          }).pipe(Effect.provide(db))
          yield* boot(
            eventually(
              'child',
              Effect.map(
                allTurns,
                (rows) =>
                  rows.length === (withTurnRow ? 4 : 3) && rows.at(-1)?.state === 'completed',
              ),
            ),
          )
          yield* boot(Effect.sleep('300 millis'))
          return yield* allTurns.pipe(Effect.provide(db))
        }),
      )
      expect(seeded).toHaveLength(withTurnRow ? 4 : 3)
      expect(h.sandbox.spawns).toHaveLength(3)
      expect(promptOf(h, 2)).toContain('戻ってから始める')
      expect(inherited(firstPrompt(h, 2)).map((e) => e.text)).toEqual(['長い作業をお願い', '答え0'])
    })
  })
})

const childTurns = (childId: string) =>
  Effect.map(allTurns, (rows) => rows.filter((t) => t.sessionId === childId))

/** 親の会話の最初のターンの終わりから分岐した、Handoff を待つ子の Session を入れる */
const seedAwaitingChild = (root: InboundInput, handoff: string) =>
  Effect.gen(function* () {
    const parentConversation = (yield* allConversations).find((c) => c.parentId === null)!
    const turn = (yield* allTurns)[0]!
    const thread = yield* ensureThread(
      toConversation(parentConversation),
      { kind: 'thread', root: root.platformMessageId },
      'agent',
    )
    const childId = crypto.randomUUID()
    yield* insertSession({
      id: childId,
      conversationId: thread.id,
      status: 'active',
      branch: {
        parentId: parentConversation.id,
        parentResets: parentConversation.resets,
        until: turn.endedAt!.getTime(),
        handoff,
      },
    })
    expect((yield* allSessions).map((s) => s.id)).toContain(childId)
    return childId
  })

describe('利用許可と停止は、Handoff だけで始まる子のターンにも効く', () => {
  test('利用許可を外したチャンネルの、Handoff を待つ子は、復旧でも動かない', async () => {
    const h = harness(turnScripts({}))
    const key = { channel: 'chat', agent: 'test-agent', room: 'C1' }
    const root = inbound('長い作業をお願い', {
      room: 'C1',
      conversationKind: 'channel',
      conversationName: 'general',
      mentioned: true,
    })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* Effect.all([setAccess(key, 'everyone'), setStyle(key, 'timeline')]).pipe(
          Effect.provide(db),
        )
        yield* boot(
          Effect.gen(function* () {
            yield* (yield* Runtime).receive(root)
            yield* eventually('parent', turnsEnded(1))
          }),
        )
        const childId = yield* Effect.gen(function* () {
          const id = yield* seedAwaitingChild(root, '戻ってから始める')
          yield* setAccess(key, undefined)
          return id
        }).pipe(Effect.provide(db))
        yield* boot(Effect.sleep('300 millis'))
        expect(yield* childTurns(childId).pipe(Effect.provide(db))).toEqual([])
      }),
    )
    expect(h.sandbox.spawns).toHaveLength(1)
  })

  test('子の最初のターンを、CLI の最初の出力より前に管理の CLI で止めると、戻っても動かさない', async () => {
    let registers = 0
    const h = harness(turnScripts({ 0: branching() }), {
      register: () => (registers++ === 1 ? Effect.never : Effect.void),
    })
    const root = inbound('長い作業をお願い')
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* boot(timelineDm())
        yield* boot(
          Effect.gen(function* () {
            yield* (yield* Runtime).receive(root)
            yield* eventually(
              'child turn preparing',
              Effect.sync(() => registers === 2),
            )
            yield* stopConversation({ threadRoot: root.platformMessageId })
            yield* eventually(
              'child stopped',
              Effect.map(allTurns, (rows) => rows[1]?.state === 'interrupted'),
            )
          }),
        )
        yield* boot(Effect.sleep('300 millis'))
        const turns = yield* allTurns.pipe(Effect.provide(db))
        expect(turns.map((t) => [t.state, t.endReason, t.startedAt])).toEqual([
          ['completed', null, expect.any(Date)],
          ['interrupted', 'stopped', null],
        ])
      }),
    )
    expect(h.sandbox.spawns).toHaveLength(1)
  })

  test('Agent の停止は、まだ始まっていない子の最初のターンも止め、戻っても動かさない', async () => {
    const h = harness(turnScripts({ 1: parked() }))
    const root = inbound('長い作業をお願い')
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* boot(timelineDm())
        yield* boot(
          Effect.gen(function* () {
            yield* (yield* Runtime).receive(root)
            yield* eventually('parent', turnsEnded(1))
          }),
        )
        let childId = ''
        yield* boot(
          Effect.gen(function* () {
            yield* (yield* Runtime).receive(
              inbound('別の Agent への話', { agent: 'a', room: 'r2' }),
            )
            yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
            // 子は、別の Agent のターンが終わったときに起こされる。
            childId = yield* seedAwaitingChild(root, '戻ってから始める')
            yield* stopAgent('test-agent')
            h.sandbox.gate(1).release('hold')
            yield* eventually(
              'other agent answered',
              Effect.map(allInbound, (rows) => rows.at(-1)?.outcome === 'answered'),
            )
            yield* Effect.sleep('300 millis')
          }),
        )
        yield* boot(Effect.sleep('300 millis'))
        expect(yield* childTurns(childId).pipe(Effect.provide(db))).toEqual([])
      }),
    )
    expect(h.sandbox.spawns).toHaveLength(2)
  })
})
