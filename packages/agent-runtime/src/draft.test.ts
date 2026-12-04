import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'

import { Effect } from 'effect'

import { type DraftPad, type DraftTarget, makeDraft } from './draft.ts'
import { sessionPaths } from './paths.ts'
import { Runtime } from './runtime.ts'
import { createTurn, ensureParent, insertSession, setTurnDraft, transitionTurn } from './store.ts'
import {
  allOutbound,
  allTurns,
  deliveredRows,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  onSharedDb,
  run,
  seedInbound,
  stopConversation,
  timelineDm,
  turnEnded,
  turnsEnded,
} from './testing/harness.ts'

const dmTarget: DraftTarget = { channel: 'chat', agent: 'a', room: 'C1' }
const timing = { delay: '40 millis', interval: '80 millis' } as const

type Call = {
  readonly kind: 'post' | 'edit' | 'remove'
  readonly id: string
  readonly text: string
  readonly at: number
  readonly target: DraftTarget
}

const fakePad = () => {
  const calls: Call[] = []
  const live = new Map<string, string>()
  const control = {
    failPosts: 0,
    failEdits: 0,
    failRemoves: 0,
    holdPost: undefined as Promise<void> | undefined,
  }
  let count = 0
  const record = (kind: Call['kind'], target: DraftTarget, id: string, text: string) =>
    void calls.push({ kind, id, text, at: Date.now(), target })
  const pad: DraftPad = {
    post: (target, text) =>
      Effect.gen(function* () {
        if (control.failPosts > 0) {
          control.failPosts--
          return yield* Effect.fail(new Error('post failed'))
        }
        if (control.holdPost) yield* Effect.promise(() => control.holdPost!)
        const id = `d${++count}`
        live.set(id, text)
        record('post', target, id, text)
        return id
      }),
    edit: (target, id, text) =>
      Effect.suspend(() => {
        if (control.failEdits > 0) {
          control.failEdits--
          return Effect.fail(new Error('edit failed'))
        }
        live.set(id, text)
        record('edit', target, id, text)
        return Effect.void
      }),
    remove: (target, id) =>
      Effect.suspend(() => {
        if (control.failRemoves > 0) {
          control.failRemoves--
          return Effect.fail(new Error('remove failed'))
        }
        live.delete(id)
        record('remove', target, id, '')
        return Effect.void
      }),
  }
  const of = (kind: Call['kind']) => calls.filter((c) => c.kind === kind)
  return { pad, calls, live, control, of }
}

const until = (what: string, check: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 300; i++) {
      if (check()) return
      yield* Effect.sleep('10 millis')
    }
    yield* Effect.die(new Error(`timed out: ${what}`))
  })

const persisted = () => {
  const ids: (string | null)[] = []
  return { ids, persist: (id: string | null) => Effect.sync(() => void ids.push(id)) }
}

const scenario = <A>(
  pad: DraftPad,
  persist: (id: string | null) => Effect.Effect<void, unknown>,
  body: (draft: Effect.Success<ReturnType<typeof makeDraft>>) => Effect.Effect<A>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const draft = yield* makeDraft(pad, dmTarget, persist, timing)
        return yield* body(draft)
      }),
    ),
  )

describe('Draft Reply', () => {
  test('出すまでの時間より前にツールの使用で消えた前置きは、チャットに出さない', async () => {
    const fake = fakePad()
    const store = persisted()
    await scenario(fake.pad, store.persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('確認します')
        yield* draft.retract
        yield* Effect.sleep('200 millis')
      }),
    )
    expect(fake.calls).toEqual([])
    expect(store.ids).toEqual([])
  })

  test('空白だけの文は出さない', async () => {
    const fake = fakePad()
    await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('\n')
        yield* Effect.sleep('200 millis')
      }),
    )
    expect(fake.calls).toEqual([])
  })

  test('時間が過ぎた文を 1 度だけ出し、続きは最新の文を、間隔を空けてまとめて書き換える', async () => {
    const fake = fakePad()
    const store = persisted()
    await scenario(fake.pad, store.persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('こん')
        yield* until('posted', () => fake.of('post').length === 1)
        for (const part of ['に', 'ち', 'は']) yield* draft.append(part)
        yield* until('edited', () => fake.of('edit').length === 1)
        yield* draft.append('。')
        yield* until('edited again', () => fake.of('edit').length === 2)
        yield* Effect.sleep('200 millis')
      }),
    )
    expect(fake.of('post').map((c) => c.text)).toEqual(['こん'])
    expect(fake.of('edit').map((c) => c.text)).toEqual(['こんにちは', 'こんにちは。'])
    const sent = fake.calls.filter((c) => c.kind !== 'remove')
    for (const [i, call] of sent.entries())
      if (i > 0) expect(call.at - sent[i - 1]!.at).toBeGreaterThanOrEqual(70)
    expect(store.ids[0]).toBe('d1')
  })

  test('出した後に取り消すと、チャットから消し、ターンの覚えも下ろす', async () => {
    const fake = fakePad()
    const store = persisted()
    await scenario(fake.pad, store.persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('前置き')
        yield* until('posted', () => fake.of('post').length === 1)
        yield* draft.retract
      }),
    )
    expect(fake.live.size).toBe(0)
    expect(store.ids).toEqual(['d1', null])
  })

  test('新しい文を始めると、出ている文は消え、次の文が新しく出る', async () => {
    const fake = fakePad()
    await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('一つ目')
        yield* until('first', () => fake.of('post').length === 1)
        yield* draft.reset
        yield* draft.append('二つ目')
        yield* until('second', () => fake.of('post').length === 2)
      }),
    )
    expect(fake.of('post').map((c) => c.text)).toEqual(['一つ目', '二つ目'])
    expect(fake.of('remove').map((c) => c.id)).toEqual(['d1', 'd2'])
  })

  test('take は出ている発言の id を返し、以後は書き換えも取り消しもしない', async () => {
    const fake = fakePad()
    const taken = await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('答え')
        yield* until('posted', () => fake.of('post').length === 1)
        const id = yield* draft.take
        yield* draft.append('の続き')
        yield* draft.retract
        yield* Effect.sleep('250 millis')
        return id
      }),
    )
    expect(taken).toBe('d1')
    expect(fake.calls.map((c) => c.kind)).toEqual(['post'])
    expect(fake.live.get('d1')).toBe('答え')
  })

  test('出る前に take すると何も返さず、その文はもう出さない', async () => {
    const fake = fakePad()
    const taken = await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('答え')
        const id = yield* draft.take
        yield* Effect.sleep('200 millis')
        return id
      }),
    )
    expect(taken).toBeUndefined()
    expect(fake.calls).toEqual([])
  })

  test('take の後でも、新しい文を始めれば次の Draft Reply が出る', async () => {
    const fake = fakePad()
    await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('一つ目')
        yield* until('first', () => fake.of('post').length === 1)
        yield* draft.take
        yield* draft.reset
        yield* draft.append('二つ目')
        yield* until('second', () => fake.of('post').length === 2)
      }),
    )
    expect([...fake.live.keys()]).toEqual(['d1'])
  })

  test('投稿に失敗した文は出し直さず、ターンも失敗させず、次の文から出す', async () => {
    const fake = fakePad()
    fake.control.failPosts = 1
    await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('前置き')
        yield* until('post attempted', () => fake.control.failPosts === 0)
        yield* draft.append('の続き')
        yield* Effect.sleep('400 millis')
        expect(fake.of('post')).toEqual([])
        yield* draft.reset
        yield* draft.append('答え')
        yield* until('next text posted', () => fake.of('post').length === 1)
      }),
    )
    expect(fake.of('post').map((c) => c.text)).toEqual(['答え'])
  })

  test('書き換えに失敗したら、長く待ってから最新の文で書き換え直す', async () => {
    const fake = fakePad()
    await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('答え')
        yield* until('posted', () => fake.of('post').length === 1)
        fake.control.failEdits = 1
        yield* draft.append('です')
        yield* until('edit attempted', () => fake.control.failEdits === 0)
        const failedAt = Date.now()
        yield* until('edited after failure', () => fake.of('edit').length === 1)
        expect(fake.of('edit')[0]!.at - failedAt).toBeGreaterThanOrEqual(250)
      }),
    )
    expect(fake.of('edit').map((c) => c.text)).toEqual(['答えです'])
  })

  test('消すのに失敗したら消し直し、消せたときにターンの覚えを下ろす', async () => {
    const fake = fakePad()
    const memo = persisted()
    await scenario(fake.pad, memo.persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('前置き')
        yield* until('posted', () => fake.of('post').length === 1)
        fake.control.failRemoves = 1
        yield* draft.retract
      }),
    )
    expect([...fake.live.keys()]).toEqual([])
    expect(memo.ids.at(-1)).toBeNull()
  })

  test('出している途中に取り消しても、出し終えた発言が残らない', async () => {
    const fake = fakePad()
    const hold = Promise.withResolvers<void>()
    fake.control.holdPost = hold.promise
    await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('答え')
        yield* Effect.sleep('150 millis')
        const retracting = Effect.runPromise(draft.retract)
        yield* Effect.sleep('50 millis')
        hold.resolve()
        yield* Effect.promise(() => retracting)
      }),
    )
    expect(fake.of('post')).toHaveLength(1)
    expect(fake.live.size).toBe(0)
  })

  test('どう終わっても、場が閉じるときに消す', async () => {
    const fake = fakePad()
    await scenario(fake.pad, persisted().persist, (draft) =>
      Effect.gen(function* () {
        yield* draft.append('書きかけ')
        yield* until('posted', () => fake.of('post').length === 1)
      }),
    )
    expect(fake.live.size).toBe(0)
  })
})

afterEach(disposeSandboxes)

type Fake = ReturnType<typeof fakePad>
type Script = Parameters<typeof harness>[0]

const withDrafts = (script: Script, overrides: Parameters<typeof harness>[1] = {}) => {
  const fake = fakePad()
  const h = harness(script, {
    drafts: { chat: fake.pad },
    draftDelay: '30 millis',
    draftInterval: '40 millis',
    ...overrides,
  })
  return { fake, h }
}

const shown = (fake: Fake, text: string) =>
  eventually(
    `draft shows ${text}`,
    Effect.sync(() => [...fake.live.values()].includes(text)),
  )

const draftOfTurn = Effect.map(allTurns, (rows) => rows[0]?.draftMessageId)

const hold = { kind: 'park', name: 'hold' } as const

describe('ターンの間の Draft Reply', () => {
  test('最後の文は、出ている Draft Reply をそのまま final の送信メッセージが受け取る', async () => {
    const { fake, h } = withDrafts(() => ({
      first: {
        steps: [
          { kind: 'stream', chunks: ['こん', 'にちは'] },
          hold,
          { kind: 'say', text: 'こんにちは' },
        ],
      },
    }))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('挨拶して', { platformMessageId: '1700.1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* shown(fake, 'こんにちは')
        expect(yield* draftOfTurn).toBe('d1')
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        yield* deliveredRows(1)
        expect(yield* draftOfTurn).toBeNull()
        expect((yield* allOutbound).map((r) => [r.kind, r.draftMessageId])).toEqual([
          ['final', 'd1'],
        ])
      }),
    )
    expect(h.delivered.map((m) => [m.kind, m.draftMessageId])).toEqual([['final', 'd1']])
    expect(fake.of('remove')).toEqual([])
    expect(fake.of('post').map((c) => c.target)).toEqual([
      { channel: 'chat', agent: 'test-agent', room: 'c1', threadRoot: '1700.1' },
    ])
  })

  test('ツールを使い始めたら、前置きの Draft Reply を消し、答えは新しいメッセージとして送る', async () => {
    const { fake, h } = withDrafts(() => ({
      first: {
        steps: [
          { kind: 'stream', chunks: ['確認します'], pauseMs: 300, toolUse: true },
          { kind: 'tool', name: 'Bash' },
          { kind: 'stream', chunks: ['答え'] },
          { kind: 'say', text: '答え' },
        ],
      },
    }))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('調べて'))
        yield* eventually('turn completed', turnsEnded(1))
        yield* deliveredRows(1)
        expect(yield* draftOfTurn).toBeNull()
      }),
    )
    expect(fake.of('post').map((c) => c.text)).toEqual(['確認します'])
    expect(fake.of('remove').map((c) => c.id)).toEqual(['d1'])
    expect(fake.live.size).toBe(0)
    expect(h.delivered.map((m) => [m.body, m.draftMessageId])).toEqual([['答え', undefined]])
  })

  test('見送った後の文は、Draft Reply に出さない', async () => {
    const { fake, h } = withDrafts(() => ({
      first: {
        steps: [
          { kind: 'tool', name: 'mcp__kurumi__skip_reply', input: {} },
          { kind: 'stream', chunks: ['見送る理由です'], pauseMs: 300 },
          { kind: 'say', text: '見送る理由です' },
        ],
      },
    }))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('ありがとう'))
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    expect(fake.calls).toEqual([])
    expect(h.delivered).toEqual([])
  })

  test('ターンが中断されたら、出ている Draft Reply を消す', async () => {
    const { fake, h } = withDrafts(() => ({
      first: { steps: [{ kind: 'stream', chunks: ['書いています'] }, hold] },
    }))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* timelineDm()
        yield* runtime.receive(inbound('長い作業'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* shown(fake, '書いています')
        yield* stopConversation()
        yield* eventually('interrupted', turnEnded('interrupted'))
        yield* eventually(
          'draft removed',
          Effect.sync(() => fake.live.size === 0),
        )
        expect(yield* draftOfTurn).toBeNull()
      }),
    )
    expect(fake.of('remove').map((c) => c.id)).toEqual(['d1'])
  })

  test('落ちたターンが残した Draft Reply を、次の起動で消す', async () => {
    const { fake, h } = withDrafts(() => ({ first: { steps: [] } }))
    const abandoned = { channel: 'chat', agent: 'test-agent', room: 'c1', threadRoot: undefined }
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
      const turnId = yield* createTurn({ sessionId: 's1', inboundIds: [seeded!.id] })
      yield* transitionTurn(turnId, 'queued', 'running', { promptUuid: 'p1' })
      yield* setTurnDraft(turnId, 'd9')
    })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* seed.pipe(Effect.provide(db))
        yield* boot(
          eventually(
            'draft removed',
            Effect.sync(() => fake.of('remove').length === 1),
          ),
        )
      }),
    )
    expect(fake.of('remove').map((c) => [c.id, c.target])).toEqual([['d9', abandoned]])
  })

  test('Memory の整理のターンは、部分メッセージを求めず、Draft Reply も出さない', async () => {
    let clock = 0
    const { fake, h } = withDrafts(
      (n) =>
        n === 0
          ? { first: { steps: [{ kind: 'say', text: '答え' }] } }
          : {
              first: {
                steps: [
                  { kind: 'stream', chunks: ['整理中'], pauseMs: 300 },
                  { kind: 'say', text: '整理中' },
                ],
              },
            },
      {
        maintenance: {
          interval: '20 millis',
          now: () => Date.now() + clock,
          nightHour: new Date(Date.now() + 3_600_000).getHours(),
        },
      },
    )
    await onSharedDb(h, (boot) =>
      boot(
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('話す'))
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
    expect(h.sandbox.spawns[0]!.args).toContain('--include-partial-messages')
    expect(h.sandbox.spawns[1]!.args).not.toContain('--include-partial-messages')
    expect(fake.calls).toEqual([])
  })
})
