import { afterEach, describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import { Runtime } from './runtime.ts'
import { createTurn, ensureThread, insertSession } from './store.ts'
import type { Script } from './testing/fake-cli.ts'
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
        const runtime = yield* Runtime
        yield* runtime.receive(root)
        yield* eventually('child turn', turnsEnded(2))
        yield* eventually('delivered', finalsDelivered(h, 2))

        const [parent, child] = yield* allSessions
        expect(child!.threadRoot).toBe(root.platformMessageId)
        expect(child!.fork).toMatchObject({
          parentSessionId: parent!.id,
          parentClaudeSessionId: parent!.claudeSessionId,
          atUuid: (yield* allTurns)[0]!.lastAssistantUuid,
          handoff: '調査を続ける',
        })
        const threads = (yield* allConversations).filter((c) => c.parentId !== null)
        expect(threads.map((c) => [c.threadRoot, c.createdBy, c.joined])).toEqual([
          [root.platformMessageId, 'agent', true],
        ])
        // Handoff は利用者の受信メッセージとして残さない。
        expect((yield* allInbound).map((m) => m.body)).toEqual(['長い作業をお願い'])
        expect(promptOf(h, 1)).toContain('調査を続ける')
        expect(h.sandbox.spawns[1]!.args.join(' ')).toContain('--fork-session')
      }),
    )
    expect(h.delivered.map((m) => [m.kind, m.body, m.threadRoot])).toEqual([
      ['final', 'スレッドで続けます', undefined],
      ['final', '答え1', root.platformMessageId],
    ])
  })

  test('親のターンが正常に終わらなければ、分岐しない', async () => {
    const h = harness(() => ({
      first: { steps: [branch('調査を続ける')], finish: { isError: true } },
    }))
    await run(
      h,
      Effect.gen(function* () {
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
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業をお願い'))
        yield* eventually('child turn', turnsEnded(2))
        yield* Effect.sleep('100 millis')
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
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業をお願い'))
        yield* eventually('child turn', turnsEnded(2))
        yield* Effect.sleep('100 millis')
        const sessions = yield* allSessions
        expect(sessions).toHaveLength(2)
        expect(sessions[1]!.fork?.handoff).toBe('最初の引き継ぎ')
        expect(yield* allTurns).toHaveLength(2)
      }),
    )
  })

  describe('障害から戻っても、子の最初のターンは 2 度動かない', () => {
    test('子のターンが動いている途中でホストが止まっても、戻ったときにやり直さない', async () => {
      const h = harness(turnScripts({ 0: branching(), 1: parked() }))
      await onSharedDb(h, (boot, db) =>
        Effect.gen(function* () {
          yield* boot(
            Effect.gen(function* () {
              const runtime = yield* Runtime
              yield* runtime.receive(inbound('長い作業をお願い'))
              yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
            }),
          )
          yield* boot(Effect.sleep('300 millis'))
          yield* boot(Effect.sleep('200 millis'))
          const turns = yield* allTurns.pipe(Effect.provide(db))
          expect(turns.map((t) => [t.state, t.endReason])).toEqual([
            ['completed', null],
            ['interrupted', 'host_stopped'],
          ])
        }),
      )
      expect(h.sandbox.spawns).toHaveLength(2)
    })

    test.each([
      ['子のターンがまだ無い', false],
      ['子のターンの行はあるが、CLI の出力を受ける前に止まった', true],
    ])('親が終わり、%s状態からは、戻ったときに 1 回だけ動く', async (_, withTurnRow) => {
      const h = harness(turnScripts({}))
      const seeded = await onSharedDb(h, (boot, db) =>
        Effect.gen(function* () {
          const root = inbound('長い作業をお願い')
          yield* boot(
            Effect.gen(function* () {
              const runtime = yield* Runtime
              yield* runtime.receive(root)
              yield* eventually('parent', turnsEnded(1))
            }),
          )
          yield* Effect.gen(function* () {
            const [parentConversation] = yield* allConversations
            const [parent] = yield* allSessions
            const turn = (yield* allTurns)[0]!
            const thread = yield* ensureThread(parentConversation!, root.platformMessageId, 'agent')
            const childId = crypto.randomUUID()
            yield* insertSession({
              id: childId,
              claudeSessionId: crypto.randomUUID(),
              conversationId: thread.id,
              status: 'active',
              fork: {
                parentSessionId: parent!.id,
                parentClaudeSessionId: parent!.claudeSessionId!,
                atUuid: turn.lastAssistantUuid!,
                until: turn.endedAt!.getTime(),
                handoff: '戻ってから始める',
              },
            })
            if (withTurnRow) yield* createTurn({ sessionId: childId, inboundIds: [] })
          }).pipe(Effect.provide(db))
          yield* boot(
            eventually(
              'child',
              Effect.map(
                allTurns,
                (rows) =>
                  rows.length === (withTurnRow ? 3 : 2) && rows.at(-1)?.state === 'completed',
              ),
            ),
          )
          yield* boot(Effect.sleep('300 millis'))
          return yield* allTurns.pipe(Effect.provide(db))
        }),
      )
      expect(seeded).toHaveLength(withTurnRow ? 3 : 2)
      expect(h.sandbox.spawns).toHaveLength(2)
      expect(promptOf(h, 1)).toContain('戻ってから始める')
    })
  })
})
