import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative as relativePath } from 'node:path'

import { Deferred, Effect, Exit, Fiber, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { z } from 'zod'

import { addControlRequest, listPendingControlRequests } from './control-store.ts'
import { type ApprovalRequest, Runtime, Undeliverable } from './runtime.ts'
import type { Step } from './testing/fake-cli.ts'
import {
  type Harness,
  allConversations,
  allInbound,
  allOutbound,
  allOutboundPosts,
  allSessions,
  allToolCalls,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  onSharedDb,
  pathsOf,
  parked,
  resetConversation,
  run,
  say,
  stopAgent,
  stopConversation,
  turnEnded,
  turnsEnded,
} from './testing/harness.ts'

const write = (name: string, file: string, input: Record<string, unknown> = {}) =>
  ({ kind: 'tool', name, input, writes: { path: file, content: 'x' } }) as const
const textOf = (text: string) => expect.stringContaining(`"text":${JSON.stringify(text)}`)
const holdStep = { kind: 'park', name: 'hold' } as const
const doneStep = { kind: 'say', text: 'done' } as const
const workspace = (h: Harness) =>
  Effect.map(allSessions, ([session]) => pathsOf(h, session!).workspaceDir)
const InitializeLine = z.looseObject({
  type: z.literal('control_request'),
  request: z.looseObject({
    subtype: z.literal('initialize'),
    appendSystemPrompt: z.string().optional(),
    systemPrompt: z.string().optional(),
    sdkMcpServerManifests: z.record(z.string(), z.unknown()).optional(),
  }),
})
const initialization = (h: Harness) =>
  h.sandbox
    .received(0)
    .flatMap((line) => {
      const parsed = InitializeLine.safeParse(line)
      return parsed.success ? [parsed.data.request] : []
    })
    .at(0)
const relative = (h: Harness, dir: string) => relativePath(h.agentDir, dir)
const ran = (dir: string) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.txt'))
    .toSorted()
const atHold = (h: Harness) => Effect.promise(() => h.sandbox.gate(0).reached('hold'))
const asking = () => {
  const requests: ApprovalRequest[] = []
  return {
    requests,
    onApprovalRequest: (r: ApprovalRequest) => Effect.sync(() => void requests.push(r)),
  }
}
const requested = (requests: ApprovalRequest[]) =>
  eventually(
    'approval requested',
    Effect.sync(() => requests.length === 1),
  )

const askScript = () => ({
  first: { steps: [write('Write', 'ask.txt', { file_path: 'ask.txt' }), holdStep, doneStep] },
})

const hanging = () => {
  const ids: string[] = []
  const notified = Promise.withResolvers<void>()
  return {
    ids,
    notified,
    onApprovalRequest: (r: ApprovalRequest) =>
      Effect.promise(() => {
        ids.push(r.id)
        return notified.promise
      }),
  }
}

const pendingRegister = () => {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  return {
    entered,
    released,
    register: () =>
      Effect.promise(() => {
        entered.resolve()
        return released.promise
      }),
  }
}

const send = (text: string, extra: { id?: string; dropMeta?: boolean } = {}) =>
  ({
    kind: 'tool',
    name: 'mcp__kurumi__send_message',
    input: { text },
    ...extra,
  }) as const
const skip = (reason?: string) =>
  ({ kind: 'tool', name: 'mcp__kurumi__skip_reply', input: { reason } }) as const
// fold は、その時点で CLI に届いている押し込みだけを読むので、届いてから止めた CLI を進める。
const pushReachedCli = (h: Harness, body: string) =>
  eventually(
    'push reached the CLI',
    Effect.sync(() => JSON.stringify(h.sandbox.received(0)).includes(body)),
  )
const pushedAfterHold = (first: Step[], next: Step[]) =>
  harness(() => ({ first: { steps: [holdStep, ...first] }, next: { steps: next } }))
const deliveredRows = (count: number) =>
  eventually(
    'delivered',
    Effect.map(
      allOutbound,
      (rows) => rows.length === count && rows.every((r) => r.state === 'delivered'),
    ),
  )
const toolResultErrors = (h: Harness) =>
  Effect.map(allSessions, ([session]) => {
    const { configDir } = pathsOf(h, session!)
    return readdirSync(join(configDir, 'projects'), { recursive: true })
      .filter((f) => String(f).endsWith('.jsonl'))
      .flatMap((f) =>
        readFileSync(join(configDir, 'projects', String(f)), 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line): unknown => JSON.parse(line)),
      )
      .filter((row) => JSON.stringify(row).includes('"is_error":true'))
  })

const revokedOnce = (h: Harness) =>
  Effect.gen(function* () {
    yield* eventually(
      'revoked',
      Effect.sync(() => h.gateway.revoked.length > 0),
    )
    yield* Effect.sleep('100 millis')
    expect(h.gateway.registered).toHaveLength(1)
    expect(h.gateway.revoked).toEqual([h.gateway.registered[0]!.token])
  })

afterEach(disposeSandboxes)

describe('Runtime', () => {
  test('1 つの受信が 1 つのターンになり、最後の文が 1 回だけ届く', async () => {
    const h = harness(() => say('こんにちは'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        expect(yield* runtime.receive(inbound('やあ'))).toBe('stored')
        yield* eventually('turn completed', turnsEnded(1))
        yield* eventually(
          'delivered',
          Effect.map(allOutbound, (rows) => rows.length === 1 && rows[0]?.state === 'delivered'),
        )
        expect((yield* allInbound).map((m) => m.outcome)).toEqual(['answered'])
        expect((yield* allInbound)[0]?.answeredAt).toBeInstanceOf(Date)
      }),
    )
    expect(h.delivered.map((m) => [m.kind, m.body, m.channel, m.room])).toEqual([
      ['final', 'こんにちは', 'chat', 'c1'],
    ])
    expect(h.sandbox.spawns).toHaveLength(1)
    expect(h.sandbox.alive()).toBe(0)
  })
  test('ターンの登録に Session の Agent が入り、ゲートウェイはその Agent の資格情報を選べる', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('やあ'))
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    expect(h.gateway.registered.map((g) => g.agent)).toEqual(['test-agent'])
  })
  test('同じ platform_message_id の 2 度目は duplicate で、ターンに渡る受信は 1 つ', async () => {
    const h = harness(() => say('一度だけ'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const message = inbound('同じ')
        expect(yield* runtime.receive(message)).toBe('stored')
        expect(yield* runtime.receive(message)).toBe('duplicate')
        yield* eventually('turn completed', turnsEnded(1))
        expect(yield* allInbound).toHaveLength(1)
        expect(yield* allTurns).toHaveLength(1)
      }),
    )
    expect(h.sandbox.spawns).toHaveLength(1)
  })

  test('receive が返った時点で受信は DB にコミット済み', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('すぐ残る'))
        expect((yield* allInbound).map((m) => m.body)).toEqual(['すぐ残る'])
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        h.sandbox.gate(0).release('hold')
      }),
    )
  })

  test('DB に書けないとき receive は失敗する', async () => {
    const h = harness(() => say('届かない'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const sql = yield* SqlClient.SqlClient
        yield* sql`DROP TABLE inbound_messages`
        expect(Exit.isFailure(yield* Effect.exit(runtime.receive(inbound('落ちる'))))).toBe(true)
      }),
    )
    expect(h.sandbox.spawns).toHaveLength(0)
  })

  test('ターンは、Session の Agent の作業場所、HOME、設定の置き場所、モデル、git の名前とメールで動く', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('a へ', { agent: 'a' }))
        yield* eventually('a turn', turnsEnded(1))
        yield* runtime.receive(inbound('b へ', { agent: 'b' }))
        yield* eventually('b turn', turnsEnded(2))
      }),
    )
    const [a, b] = h.sandbox.spawns
    const { a: agentA, b: agentB } = h.config.agents
    expect(a?.turn).toMatchObject({
      workspaceDir: join(agentA!.dir, 'work'),
      homeDir: join(agentA!.dir, 'home'),
      agentConfigDir: join(agentA!.dir, 'config'),
      git: { name: 'Agent a', email: 'a@example.com' },
    })
    expect(a?.args).toContain('--model=model-a')
    expect(b?.turn).toMatchObject({
      workspaceDir: join(agentB!.dir, 'work'),
      homeDir: join(agentB!.dir, 'home'),
      agentConfigDir: join(agentB!.dir, 'config'),
      git: { name: 'Agent b', email: 'b@example.com' },
    })
    expect(b?.args).toContain('--model=model-b')
    expect(b?.args).not.toContain('--model=model-a')
  })

  test('設定に無い Agent の受信は受け取らず、保存もしない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const exit = yield* runtime.receive(inbound('誰へ', { agent: 'nobody' })).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(yield* allInbound).toEqual([])
      }),
    )
  })

  describe('同じ会話の 2 つの Agent', () => {
    test('それぞれの Session を持ち、自分の Session の文脈で再開する', async () => {
      const h = harness(() => say('はい'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('a への 1 つ目', { agent: 'a' }))
          yield* eventually('a turn', turnsEnded(1))
          yield* runtime.receive(inbound('b への 1 つ目', { agent: 'b' }))
          yield* eventually('b turn', turnsEnded(2))
          yield* runtime.receive(inbound('a への 2 つ目', { agent: 'a' }))
          yield* eventually('a again', turnsEnded(3))

          const sessions = yield* allSessions
          expect(sessions.map((s) => `${s.agent} ${s.status}`).toSorted()).toEqual([
            'a active',
            'b active',
          ])
          const a = sessions.find((s) => s.agent === 'a')!
          expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false, true])
          expect(h.sandbox.spawns[2]?.args).toContain(`--resume=${a.claudeSessionId}`)
        }),
      )
      expect(h.gateway.registered.map((g) => g.agent)).toEqual(['a', 'b', 'a'])
    })

    test('ターンは並べて動き、受信は受け取った Agent のターンにだけ渡る', async () => {
      const h = harness(() => parked())
      const saw = (n: number, body: string) => JSON.stringify(h.sandbox.received(n)).includes(body)
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('a への依頼', { agent: 'a' }))
          yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
          yield* runtime.receive(inbound('b への依頼', { agent: 'b' }))
          yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
          expect(h.sandbox.alive()).toBe(2)

          yield* runtime.receive(inbound('a への追加', { agent: 'a' }))
          yield* eventually(
            'pushed to a',
            Effect.sync(() => saw(0, 'a への追加')),
          )
          h.sandbox.gate(0).release('hold')
          h.sandbox.gate(1).release('hold')
          yield* eventually('both completed', turnsEnded(2))
        }),
      )
      expect(h.sandbox.spawns).toHaveLength(2)
      expect([saw(0, 'b への依頼'), saw(1, 'a への依頼'), saw(1, 'a への追加')]).toEqual([
        false,
        false,
        false,
      ])
      expect(saw(1, 'b への依頼')).toBe(true)
    })

    test('/stop と /reset は、その Agent の Session とターンにだけ効く', async () => {
      const h = harness(() => parked())
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('a への依頼', { agent: 'a' }))
          yield* runtime.receive(inbound('b への依頼', { agent: 'b' }))
          yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
          yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
          const bTurn = [0, 1].find((n) =>
            JSON.stringify(h.sandbox.received(n)).includes('b への'),
          )!

          yield* stopConversation({ agent: 'a' })
          yield* eventually(
            'a interrupted',
            Effect.map(allTurns, (rows) => rows.some((t) => t.state === 'interrupted')),
          )
          yield* resetConversation({ agent: 'a' })
          yield* Effect.sleep('200 millis')
          expect((yield* allTurns).map((t) => t.state).toSorted()).toEqual([
            'interrupted',
            'running',
          ])
          const sessions = yield* allSessions
          expect(sessions.map((s) => `${s.agent} ${s.status}`).toSorted()).toEqual([
            'a active',
            'a ended',
            'b active',
          ])

          h.sandbox.gate(bTurn).release('hold')
          yield* eventually(
            'b completed',
            Effect.map(allTurns, (rows) => rows.some((t) => t.state === 'completed')),
          )
        }),
      )
    })
  })
  describe('同時実行', () => {
    test('1 つのセッションで同時に動くターンは 1 つで、閉じ始めたターンの後に届いた受信は次のターンで回る', async () => {
      const h = harness(() => say('答え'))
      const hold = h.sandbox.holdDispose()
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('1 つ目'))
          yield* Effect.promise(() => hold.entered)
          yield* runtime.receive(inbound('2 つ目'))
          yield* Effect.sleep('200 millis')
          expect(h.sandbox.spawns).toHaveLength(1)

          hold.release()
          yield* eventually('both completed', turnsEnded(2))
          expect(h.sandbox.spawns).toHaveLength(2)
        }),
      )
      expect(h.sandbox.alive()).toBe(0)
    })

    test('セッションをまたいだ同時実行は上限を超えない', async () => {
      const h = harness(() => parked(), { maxConcurrentTurns: 2 })
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          for (const room of ['c1', 'c2', 'c3']) yield* runtime.receive(inbound('並ぶ', { room }))
          yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
          yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
          yield* Effect.sleep('200 millis')
          expect(h.sandbox.spawns).toHaveLength(2)
          expect(h.sandbox.alive()).toBe(2)

          h.sandbox.gate(0).release('hold')
          yield* Effect.promise(() => h.sandbox.gate(2).reached('hold'))
          expect(h.sandbox.alive()).toBeLessThanOrEqual(2)
          h.sandbox.gate(1).release('hold')
          h.sandbox.gate(2).release('hold')
          yield* eventually('all completed', turnsEnded(3))
        }),
      )
      expect(h.sandbox.spawns).toHaveLength(3)
      expect(h.sandbox.alive()).toBe(0)
    })
  })
  test('配達関数が届けられないと答えた行は、送り直さずに failed で終え、Session は続く', async () => {
    let attempts = 0
    const h = harness((n) => say(`答え ${n}`), {
      deliver: (m) =>
        Effect.suspend(() => {
          attempts++
          return m.body === '答え 0'
            ? Effect.fail(new Undeliverable({ reason: 'not_in_channel' }))
            : Effect.succeed([])
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('外された後'))
        yield* eventually(
          'failed',
          Effect.map(allOutbound, (rows) => rows[0]?.state === 'failed'),
        )
        yield* runtime.receive(inbound('招き直した後'))
        yield* eventually(
          'delivered',
          Effect.map(allOutbound, (rows) => rows[1]?.state === 'delivered'),
        )
        yield* Effect.sleep('1500 millis')
        expect((yield* allSessions).map((s) => s.status)).toEqual(['active'])
      }),
    )
    expect(attempts).toBe(2)
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
  })

  test('配達関数が 1 度失敗しても、後で配達されて delivered になる', async () => {
    let attempts = 0
    const succeeded: string[] = []
    const h = harness(() => say('届け直す'), {
      deliver: (m) =>
        Effect.suspend(() => {
          attempts++
          if (attempts === 1) return Effect.fail(new Error('チャンネルが落ちている'))
          succeeded.push(m.body)
          return Effect.succeed([])
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('届けて'))
        yield* eventually(
          'delivered',
          Effect.map(allOutbound, (rows) => rows.length === 1 && rows[0]?.state === 'delivered'),
        )
      }),
    )
    expect(attempts).toBe(2)
    expect(succeeded).toEqual(['届け直す'])
  })

  test('ある会話の配達が失敗し続けても、ほかの会話の行は届き、失敗した会話の中の順は保たれる', async () => {
    const succeeded: string[] = []
    const h = harness(
      (n) =>
        n === 0
          ? { first: { steps: [send('途中経過'), { kind: 'say', text: '最後の文' }] } }
          : say('別の会話の答え'),
      {
        deliver: (m) =>
          Effect.suspend(() => {
            if (m.room === 'broken' && !succeeded.includes('別の会話の答え'))
              return Effect.fail(new Error('この会話には届かない'))
            succeeded.push(m.body)
            return Effect.succeed([])
          }),
      },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('やって', { room: 'broken' }))
        yield* eventually(
          'broken rows written',
          Effect.map(allOutbound, (rows) => rows.length === 2),
        )
        yield* runtime.receive(inbound('こちらも', { room: 'working' }))
        yield* deliveredRows(3)
      }),
    )
    expect(succeeded).toEqual(['別の会話の答え', '途中経過', '最後の文'])
  })

  test('配達関数が返らなくても、時間切れで失敗と同じに扱い、ほかの会話の行は届き、後で配達し直される', async () => {
    let stuck = true
    const succeeded: string[] = []
    const h = harness((n) => say(n === 0 ? '止まった会話の答え' : '別の会話の答え'), {
      deliveryTimeout: '200 millis',
      deliver: (m) =>
        Effect.suspend(() => {
          if (m.room === 'stuck' && stuck) {
            stuck = false
            return Effect.never
          }
          succeeded.push(m.body)
          return Effect.succeed([])
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('やって', { room: 'stuck' }))
        yield* eventually(
          'stuck delivery started',
          Effect.sync(() => !stuck),
        )
        yield* runtime.receive(inbound('こちらも', { room: 'working' }))
        yield* deliveredRows(2)
      }),
    )
    expect(succeeded).toEqual(['別の会話の答え', '止まった会話の答え'])
  })

  test('配達関数が返した ts は、送信メッセージの部分ごとに、その会話の行と共に残り、届かなかった配達の分は残らない', async () => {
    let attempts = 0
    const h = harness(() => ({ first: { steps: [send('途中経過'), doneStep] } }), {
      deliver: (m) =>
        Effect.suspend(() => {
          attempts++
          return attempts === 1
            ? Effect.fail(new Error('チャンネルが落ちている'))
            : Effect.succeed([`${m.id}a`, `${m.id}b`])
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('届けて'))
        yield* deliveredRows(2)
        const [conversation] = yield* allConversations
        expect(
          (yield* allOutboundPosts).map((r) => [
            r.outboundId,
            r.conversationId,
            r.platformMessageId,
          ]),
        ).toEqual([
          [1, conversation!.id, '1a'],
          [1, conversation!.id, '1b'],
          [2, conversation!.id, '2a'],
          [2, conversation!.id, '2b'],
        ])
      }),
    )
  })

  test('配達に失敗した後に pending へ戻せなくても、戻せるようになったら配達し直される', async () => {
    let attempts = 0
    const succeeded: string[] = []
    const h = harness(() => say('戻してから届く'), {
      deliver: (m) =>
        Effect.suspend(() => {
          attempts++
          if (attempts === 1) return Effect.fail(new Error('チャンネルが落ちている'))
          succeeded.push(m.body)
          return Effect.succeed([])
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TRIGGER reject_release BEFORE UPDATE OF state ON outbound_messages WHEN OLD.state = 'sending' AND NEW.state = 'pending' BEGIN SELECT RAISE(ABORT, 'release failed'); END`
        yield* runtime.receive(inbound('届けて'))
        yield* eventually(
          'first attempt failed',
          Effect.sync(() => attempts === 1),
        )
        yield* Effect.sleep('200 millis')
        yield* sql`DROP TRIGGER reject_release`
        yield* deliveredRows(1)
      }),
    )
    expect(succeeded).toEqual(['戻してから届く'])
  })

  test('配達の後に delivered を書けなくても、配達し直さず、書けるようになったら delivered になる', async () => {
    const h = harness(() => say('一度だけ届く'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TRIGGER reject_delivered BEFORE UPDATE OF state ON outbound_messages WHEN NEW.state = 'delivered' BEGIN SELECT RAISE(ABORT, 'delivered write failed'); END`
        yield* runtime.receive(inbound('届けて'))
        yield* eventually(
          'channel received',
          Effect.sync(() => h.delivered.length === 1),
        )
        yield* Effect.sleep('200 millis')
        yield* sql`DROP TRIGGER reject_delivered`
        yield* deliveredRows(1)
      }),
    )
    expect(h.delivered.map((m) => m.body)).toEqual(['一度だけ届く'])
  })

  test('同じセッションの 2 つ目のターンは resume で起こされ、作業場所のファイルが残っている', async () => {
    const h = harness((n) =>
      n === 0
        ? {
            first: {
              steps: [
                {
                  kind: 'tool',
                  name: 'Write',
                  writes: { path: 'note.txt', content: '前のターンのメモ' },
                },
                { kind: 'say', text: '書いた' },
              ],
            },
          }
        : say('読んだ'),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('書いて'))
        yield* eventually('first turn completed', turnsEnded(1))
        yield* runtime.receive(inbound('続けて'))
        yield* eventually('second turn completed', turnsEnded(2))

        const [session] = yield* allSessions
        expect(session?.claudeSessionId).toBeString()
        const [first, second] = h.sandbox.spawns
        expect(first?.resume).toBe(false)
        expect(second?.resume).toBe(true)
        expect(second?.args).toContain(`--resume=${session!.claudeSessionId}`)
        expect(second?.turn.workspaceDir).toBe(pathsOf(h, session!).workspaceDir)
        expect(readFileSync(join(pathsOf(h, session!).workspaceDir, 'note.txt'), 'utf8')).toBe(
          '前のターンのメモ',
        )
      }),
    )
  })

  test('Agent のディレクトリを別の場所へ移して Runtime を作り直しても、既存の Session のターンは resume で動き、作業場所のファイルが残っている', async () => {
    const h = harness((n) =>
      n === 0
        ? {
            first: {
              steps: [
                {
                  kind: 'tool',
                  name: 'Write',
                  writes: { path: 'note.txt', content: '移す前のメモ' },
                },
                { kind: 'say', text: '書いた' },
              ],
            },
          }
        : say('読んだ'),
    )
    const moved = join(mkdtempSync(join(tmpdir(), 'kurumi-moved-')), 'agent')
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* boot(
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('書いて'))
            yield* eventually('first turn completed', turnsEnded(1))
          }),
        )
        renameSync(h.agentDir, moved)
        yield* Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('続けて'))
          yield* eventually('second turn completed', turnsEnded(2))
        }).pipe(
          Effect.provide(
            Runtime.layer({
              ...h.config,
              agents: { 'test-agent': { ...h.config.agents['test-agent']!, dir: moved } },
            }).pipe(Layer.provideMerge(db)),
          ),
        )
      }),
    )
    const [first, second] = h.sandbox.spawns
    expect(second?.resume).toBe(true)
    expect(second?.turn.workspaceDir).toBe(first!.turn.workspaceDir.replace(h.agentDir, moved))
    expect(readFileSync(join(second!.turn.workspaceDir, 'note.txt'), 'utf8')).toBe('移す前のメモ')
  })

  test('system/init の session_id が UUID の形でなければ記録せず、次のターンは resume しない', async () => {
    const h = harness(() => ({ sessionId: 'not-a-uuid', first: { steps: [doneStep] } }))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('一つ目'))
        yield* eventually('first turn completed', turnsEnded(1))
        expect((yield* allSessions)[0]?.claudeSessionId).toBeNull()
        yield* runtime.receive(inbound('二つ目'))
        yield* eventually('second turn completed', turnsEnded(2))
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false])
  })

  describe('Agent の設定', () => {
    test('設定の置き場所を追加のディレクトリとプラグインで読ませ、書ける場所の設定とシステムプロンプトへの追記は使わない', async () => {
      const h = harness(() => say('答え'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('やあ'))
          yield* eventually('completed', turnsEnded(1))
        }),
      )
      const { turn, args } = h.sandbox.spawns[0]!
      expect(turn.agentConfigDir).toBe(join(h.agentDir, 'config'))
      expect(args).toContain('--add-dir=/agent-config')
      expect(args).toContain('--plugin-dir=/agent-config')
      expect(args).toContain('--setting-sources=')
      expect(args).toContain('--strict-mcp-config')
      expect(initialization(h)).toBeDefined()
      expect(initialization(h)?.appendSystemPrompt).toBeUndefined()
      expect(initialization(h)?.systemPrompt).toBeUndefined()
    })

    test('イメージに焼いた記憶のプラグインを、設定の置き場所と並べて読ませる', async () => {
      const h = harness(() => say('答え'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('やあ'))
          yield* eventually('completed', turnsEnded(1))
        }),
      )
      expect(h.sandbox.spawns[0]!.args).toContain('--plugin-dir=/opt/kurumi/memory-plugin')
      expect(h.sandbox.spawns[0]!.args).toContain('--plugin-dir=/opt/kurumi/actions-plugin')
    })
  })

  describe('作業場所と HOME', () => {
    test('別の会話のターンも同じ作業場所と HOME をマウントし、ある会話で書いたファイルを別の会話のターンが読める', async () => {
      const h = harness((n) =>
        n === 0 ? { first: { steps: [write('Write', 'shared.txt'), doneStep] } } : say('読んだ'),
      )
      let seenByOther = false
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('書いて'))
          yield* eventually('first completed', turnsEnded(1))
          yield* runtime.receive(inbound('読んで', { room: 'c2' }))
          yield* eventually('other completed', turnsEnded(2))
          seenByOther = existsSync(join(h.sandbox.spawns[1]!.turn.workspaceDir, 'shared.txt'))
        }),
      )
      const [first, other] = h.sandbox.spawns.map((s) => s.turn)
      expect(relative(h, first!.workspaceDir)).toBe('work')
      expect(relative(h, first!.homeDir)).toBe('home')
      expect(other?.workspaceDir).toBe(first!.workspaceDir)
      expect(other?.homeDir).toBe(first!.homeDir)
      expect(other?.configDir).not.toBe(first!.configDir)
      expect(seenByOther).toBe(true)
    })

    test('Session ごとに持つのは cfg だけ', async () => {
      const h = harness(() => say('答え'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('危ない名前', { room: '../a/b' }))
          yield* eventually('completed', turnsEnded(1))
        }),
      )
      const { turn } = h.sandbox.spawns[0]!
      expect(relative(h, turn.workspaceDir)).toBe('work')
      expect(relative(h, turn.configDir)).toMatch(/^sessions\/[^/]+\/cfg$/)
    })

    test('起動すると、会話ごとだった作業場所と HOME を Agent の作業場所と HOME の下へ失わずに移す', async () => {
      const h = harness(() => say('答え'))
      const old = (conversation: string, kind: string) =>
        join(h.agentDir, 'workspaces', 'slack', conversation, kind)
      for (const conversation of ['D1', 'C%2E2']) {
        mkdirSync(join(old(conversation, 'work'), 'repo'), { recursive: true })
        writeFileSync(join(old(conversation, 'work'), 'repo', 'note.txt'), conversation)
        mkdirSync(old(conversation, 'home'), { recursive: true })
        writeFileSync(join(old(conversation, 'home'), '.profile'), conversation)
      }
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('やあ'))
          yield* eventually('completed', turnsEnded(1))
        }),
      )
      const { turn } = h.sandbox.spawns[0]!
      for (const conversation of ['D1', 'C%2E2']) {
        const moved = join('conversations', 'slack', conversation)
        expect(readFileSync(join(turn.workspaceDir, moved, 'repo', 'note.txt'), 'utf8')).toBe(
          conversation,
        )
        expect(readFileSync(join(turn.homeDir, moved, '.profile'), 'utf8')).toBe(conversation)
      }
      expect(existsSync(join(h.agentDir, 'workspaces'))).toBe(false)
    })

    test('会話ごとの置き場所の間にファイルがあっても、起動して会話の作業場所を移す', async () => {
      const h = harness(() => say('答え'))
      const legacy = join(h.agentDir, 'workspaces')
      mkdirSync(join(legacy, 'slack', 'D1', 'work'), { recursive: true })
      writeFileSync(join(legacy, 'slack', 'D1', 'work', 'note.txt'), 'D1')
      writeFileSync(join(legacy, '.DS_Store'), '')
      writeFileSync(join(legacy, 'slack', '.DS_Store'), '')
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('やあ'))
          yield* eventually('completed', turnsEnded(1))
        }),
      )
      const { turn } = h.sandbox.spawns[0]!
      expect(
        readFileSync(join(turn.workspaceDir, 'conversations', 'slack', 'D1', 'note.txt'), 'utf8'),
      ).toBe('D1')
    })

    test('移す先が既にあれば、会話ごとの作業場所を消さずに残す', async () => {
      const h = harness(() => say('答え'))
      const old = join(h.agentDir, 'workspaces', 'slack', 'D1', 'work')
      mkdirSync(old, { recursive: true })
      writeFileSync(join(old, 'note.txt'), '古い')
      const taken = join(h.agentDir, 'work', 'conversations', 'slack', 'D1')
      mkdirSync(taken, { recursive: true })
      writeFileSync(join(taken, 'note.txt'), '先客')
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('やあ'))
          yield* eventually('completed', turnsEnded(1))
        }),
      )
      expect(readFileSync(join(old, 'note.txt'), 'utf8')).toBe('古い')
      expect(readFileSync(join(taken, 'note.txt'), 'utf8')).toBe('先客')
    })

    test('空の会話の id は欠陥として落ち、Session を作らない', async () => {
      const h = harness(() => say('答え'))
      const exit = await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          return yield* Effect.exit(runtime.receive(inbound('空', { room: '' })))
        }),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      expect(existsSync(join(h.agentDir, 'sessions'))).toBe(false)
    })
  })

  test('Runtime.layer の scope を閉じると、動いていたターンの子プロセスが残らない', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('止まったまま'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        expect(h.sandbox.alive()).toBe(1)
      }),
    )
    expect(h.sandbox.alive()).toBe(0)
    expect(h.sandbox.disposed).toHaveLength(1)
  })
  test('ターンのネットワークは CLI を起こす前に 1 度作られ、ターンの後に片付く', async () => {
    const h = harness(() => say('done'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('答えて'))
        yield* eventually('completed', turnEnded('completed'))
      }),
    )
    expect(h.sandbox.networks.map((t) => t.name)).toEqual(h.sandbox.spawns.map((s) => s.turn.name))
    expect(h.sandbox.disposed.map((t) => t.name)).toEqual(h.sandbox.networks.map((t) => t.name))
  })

  test('ターンのネットワークを作れなければ、CLI を起こさず host_error の interrupted で閉じて片付ける', async () => {
    const h = harness(() => say('起きない'))
    h.sandbox.failNetworks()
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('答えて'))
        yield* eventually('interrupted', turnEnded('interrupted'))
        expect((yield* allTurns)[0]?.endReason).toBe('host_error')
        expect((yield* allInbound).map((m) => m.outcome)).toEqual(['interrupted'])
      }),
    )
    expect(h.sandbox.spawns).toHaveLength(0)
    expect(h.sandbox.disposed).toHaveLength(1)
    expect(h.gateway.revoked).toHaveLength(1)
  })

  test('どの終わり方でも、token の取り消しはコンテナの片付けより先に呼ばれる', async () => {
    const completed = harness(() => say('答え'))
    const failedNetwork = harness(() => say('起きない'))
    failedNetwork.sandbox.failNetworks()
    for (const h of [completed, failedNetwork]) {
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('答えて'))
          yield* eventually(
            'disposed',
            Effect.sync(() => h.gateway.order.includes('dispose')),
          )
        }),
      )
      expect(h.gateway.order.indexOf('revoke')).toBeGreaterThanOrEqual(0)
      expect(h.gateway.order.indexOf('revoke')).toBeLessThan(h.gateway.order.indexOf('dispose'))
    }
  })

  describe('ターンの終わり方', () => {
    test('閉じる時に DB のターンの状態が想定とずれていても、host_error の interrupted で閉じ直して知らせる', async () => {
      const h = harness(() => ({
        first: { steps: [holdStep], finish: { isError: true, terminalReason: 'api_error' } },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          const sql = yield* SqlClient.SqlClient
          yield* runtime.receive(inbound('ずれる'))
          yield* atHold(h)
          // 承認の待ちが閉じて closing に移るのと、is_error の result が重なった状態を作る。
          yield* sql`UPDATE turns SET state = 'closing'`
          h.sandbox.gate(0).release('hold')
          yield* eventually(
            'turn ended',
            Effect.map(allTurns, (rows) => rows[0]?.endedAt != null),
          )
          expect((yield* allTurns)[0]).toMatchObject({
            state: 'interrupted',
            endReason: 'host_error',
          })
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['interrupted'])
          yield* deliveredRows(1)
        }),
      )
      expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([['notice', '作業を中断しました。']])
    })

    test('result が is_error なら failed で、受信は failed、知らせが届く', async () => {
      const h = harness(() => ({
        first: { finish: { isError: true, terminalReason: 'api_error', text: '使われない' } },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('失敗する'))
          yield* eventually(
            'failed',
            Effect.map(allTurns, (rows) => rows.length === 1 && rows[0]?.state === 'failed'),
          )
          expect((yield* allTurns)[0]?.endReason).toBe('api_error')
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['failed'])
          yield* eventually(
            'notice delivered',
            Effect.map(allOutbound, (rows) => rows.length === 1 && rows[0]?.state === 'delivered'),
          )
          yield* Effect.sleep('200 millis')
          expect(yield* allTurns).toHaveLength(1)
        }),
      )
      expect(h.delivered.map((m) => m.kind)).toEqual(['notice'])
      expect(h.sandbox.spawns).toHaveLength(1)
    })

    test('CLI が途中で落ちたら interrupted で、やり直さない', async () => {
      const h = harness(() => ({ first: { steps: [{ kind: 'crash', code: 1 }] } }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('落ちる'))
          yield* eventually(
            'interrupted',
            Effect.map(allTurns, (rows) => rows.length === 1 && rows[0]?.state === 'interrupted'),
          )
          expect((yield* allTurns)[0]?.endReason).toBe('sandbox_exit')
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['interrupted'])
          yield* Effect.sleep('200 millis')
          expect(yield* allTurns).toHaveLength(1)
        }),
      )
      expect(h.sandbox.spawns).toHaveLength(1)
    })

    test('ターンの途中で DB に書けなくなったら interrupted で閉じて知らせ、やり直さない', async () => {
      const h = harness(() => say('書けない最後の文'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          const sql = yield* SqlClient.SqlClient
          yield* sql`CREATE TRIGGER reject_final BEFORE INSERT ON outbound_messages WHEN NEW.kind = 'final' BEGIN SELECT RAISE(ABORT, 'final write failed'); END`
          yield* runtime.receive(inbound('答えて'))
          yield* eventually('interrupted', turnEnded('interrupted'))
          expect((yield* allTurns)[0]?.endReason).toBe('host_error')
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['interrupted'])
          yield* eventually(
            'notice delivered',
            Effect.map(allOutbound, (rows) => rows.length === 1 && rows[0]?.state === 'delivered'),
          )
          yield* Effect.sleep('200 millis')
          expect(yield* allTurns).toHaveLength(1)
        }),
      )
      expect(h.delivered.map((m) => m.kind)).toEqual(['notice'])
      expect(h.sandbox.spawns).toHaveLength(1)
      expect(h.sandbox.alive()).toBe(0)
    })
  })

  describe('実行中の受信と /stop', () => {
    test('最後のツールの直後に届いた受信は同じターンで押し込まれ、2 つ目の result までターンは閉じない', async () => {
      const h = harness(() => ({
        first: {
          steps: [
            { kind: 'tool', name: 'Bash' },
            { kind: 'park', name: 'hold' },
            { kind: 'say', text: '一つ目の答え' },
          ],
        },
        next: { steps: [{ kind: 'say', text: '二つ目の答え' }] },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('最初'))
          yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
          expect(yield* runtime.receive(inbound('途中で追加'))).toBe('stored')
          h.sandbox.gate(0).release('hold')
          yield* eventually('turn completed', turnsEnded(1))
          yield* eventually(
            'both delivered',
            Effect.map(
              allOutbound,
              (rows) => rows.length === 2 && rows.every((r) => r.state === 'delivered'),
            ),
          )
          const [turn] = yield* allTurns
          const rows = yield* allInbound
          expect(rows.map((m) => m.outcome)).toEqual(['answered', 'answered'])
          expect(rows.map((m) => m.turnId)).toEqual([turn!.id, turn!.id])
        }),
      )
      expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([
        ['final', '一つ目の答え'],
        ['final', '二つ目の答え'],
      ])
      expect(h.sandbox.spawns).toHaveLength(1)
      expect(h.sandbox.received(0)).toContainEqual(
        expect.objectContaining({
          priority: 'next',
          message: expect.objectContaining({ content: textOf('途中で追加') }),
        }),
      )
      expect(h.sandbox.alive()).toBe(0)
    })

    test('利用者の文は、/ で始まっても CLI のコマンドにせず、最初の入力も押し込みも client_composed で渡す', async () => {
      const h = harness(() => ({
        first: { steps: [holdStep, { kind: 'say', text: '一つ目の答え' }] },
        next: { steps: [{ kind: 'say', text: '二つ目の答え' }] },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('/help'))
          yield* atHold(h)
          yield* runtime.receive(inbound('/compact'))
          h.sandbox.gate(0).release('hold')
          yield* eventually('turn completed', turnsEnded(1))
        }),
      )
      const users = h.sandbox
        .received(0)
        .filter(
          (line) =>
            typeof line === 'object' && line !== null && 'type' in line && line.type === 'user',
        )
      expect(users).toEqual([
        expect.objectContaining({
          client_composed: true,
          message: expect.objectContaining({ content: textOf('/help') }),
        }),
        expect.objectContaining({
          client_composed: true,
          priority: 'next',
          message: expect.objectContaining({ content: textOf('/compact') }),
        }),
      ])
    })

    test('closing に入った後に届いた受信は押し込まれず、次のターンで答えられる', async () => {
      const h = harness(() => say('答え'))
      const hold = h.sandbox.holdDispose()
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('最初'))
          yield* Effect.promise(() => hold.entered)
          yield* runtime.receive(inbound('窓の間に届いた'))
          expect((yield* allInbound).map((m) => m.turnId)).toEqual([expect.any(Number), null])
          hold.release()
          yield* eventually('two turns completed', turnsEnded(2))
          const rows = yield* allInbound
          expect(rows.map((m) => m.outcome)).toEqual(['answered', 'answered'])
          expect(rows[0]?.turnId).not.toBe(rows[1]?.turnId)
        }),
      )
      expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
    })

    test('押し込みの割り当てが DB の障害で失敗しても、その間に読んだ result でターンは閉じ、受信は次のターンで答えられる', async () => {
      const h = harness((n) => (n === 0 ? { first: { steps: [holdStep] } } : say('二つ目の答え')), {
        turnTimeout: '2 seconds',
      })
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          const sql = yield* SqlClient.SqlClient
          yield* runtime.receive(inbound('最初'))
          yield* atHold(h)
          yield* eventually(
            'init handled',
            Effect.map(allSessions, (rows) => rows[0]?.claudeSessionId != null),
          )
          yield* sql`CREATE TRIGGER reject_push BEFORE UPDATE OF turn_id ON inbound_messages WHEN (SELECT state FROM turns WHERE id = NEW.turn_id) = 'running' BEGIN SELECT RAISE(ABORT, 'push assign failed'); END`
          // DB の鍵を代わる代わるつかみ、receive を 1 文ずつ進めて、押し込みを受け付けてから割り当てるまでの間に result を読ませる。
          const lockDb = Effect.gen(function* () {
            const release = yield* Deferred.make<void>()
            yield* sql.withTransaction(Deferred.await(release)).pipe(Effect.forkChild)
            yield* Effect.sleep('50 millis')
            return Deferred.succeed(release, undefined)
          })
          let unlock = yield* lockDb
          const pushing = yield* runtime.receive(inbound('追加')).pipe(Effect.forkChild)
          for (const _ of ['findSession', 'storeInbound']) {
            yield* Effect.sleep('50 millis')
            const next = yield* lockDb
            yield* unlock
            unlock = next
          }
          yield* Effect.sleep('50 millis')
          h.sandbox.gate(0).release('hold')
          yield* Effect.sleep('300 millis')
          yield* unlock
          expect(yield* Fiber.join(pushing)).toBe('stored')

          yield* eventually(
            'first ended',
            Effect.map(allTurns, (rows) => rows[0]?.endedAt != null),
          )
          expect((yield* allTurns)[0]).toMatchObject({ state: 'completed', endReason: null })
          yield* eventually('pushed answered', turnsEnded(2))
          expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
            ['最初', 'answered'],
            ['追加', 'answered'],
          ])
        }),
      )
      expect(h.delivered.map((m) => m.body)).toEqual(['二つ目の答え'])
    })

    test('CLI が押し込みを cancelled にしたままターンが完了したら、その受信は答え済みでなく interrupted になる', async () => {
      const h = harness(() => ({
        first: {
          steps: [holdStep, { kind: 'cancelQueued' }, { kind: 'say', text: '一つ目の答え' }],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('最初'))
          yield* atHold(h)
          expect(yield* runtime.receive(inbound('取り消される追加'))).toBe('stored')
          yield* eventually(
            'push reached the CLI',
            Effect.sync(() => JSON.stringify(h.sandbox.received(0)).includes('取り消される追加')),
          )
          h.sandbox.gate(0).release('hold')
          yield* eventually('turn completed', turnsEnded(1))
          expect(
            (yield* allInbound).map((m) => [m.body, m.outcome, m.answeredAt instanceof Date]),
          ).toEqual([
            ['最初', 'answered', true],
            ['取り消される追加', 'interrupted', false],
          ])
        }),
      )
    })

    test('/stop は押し込みを cancelled にして実行させず、ターンも受信も interrupted になる', async () => {
      const h = harness(() => ({
        first: {
          steps: [
            { kind: 'tool', name: 'Write', writes: { path: 'started.txt', content: '' } },
            { kind: 'hang' },
          ],
        },
        next: {
          steps: [{ kind: 'tool', name: 'Write', writes: { path: 'pushed.txt', content: 'x' } }],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('長い作業'))
          const [session] = yield* allSessions
          yield* eventually(
            'tool started',
            Effect.sync(() => existsSync(join(pathsOf(h, session!).workspaceDir, 'started.txt'))),
          )
          yield* runtime.receive(inbound('追加の指示'))
          expect((yield* allInbound).map((m) => m.turnId)).toEqual([
            expect.any(Number),
            expect.any(Number),
          ])
          yield* stopConversation()
          yield* eventually('interrupted', turnEnded('interrupted'))
          expect((yield* allTurns)[0]?.endReason).toBe('stopped')
          expect((yield* allInbound).map((m) => [m.body, m.outcome, m.turnId !== null])).toEqual([
            ['長い作業', 'interrupted', true],
            ['追加の指示', 'interrupted', true],
          ])
          yield* eventually(
            'notice delivered',
            Effect.map(allOutbound, (rows) => rows.length === 1 && rows[0]?.state === 'delivered'),
          )
          yield* Effect.sleep('300 millis')
          expect(existsSync(join(pathsOf(h, session!).workspaceDir, 'pushed.txt'))).toBe(false)
          expect(h.sandbox.received(0)).toContainEqual(
            expect.objectContaining({
              request: expect.objectContaining({ subtype: 'interrupt', cancel_queued: true }),
            }),
          )
        }),
      )
      expect(h.delivered.map((m) => m.kind)).toEqual(['notice'])
      expect(h.sandbox.spawns).toHaveLength(1)
      expect(h.sandbox.alive()).toBe(0)
    })

    test('/stop の前から待っていた受信は動かず、/stop の後の受信は新しいコンテナで resume して答えられる', async () => {
      const h = harness(() => say('答え'))
      const hold = h.sandbox.holdDispose()
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('最初'))
          yield* Effect.promise(() => hold.entered)
          yield* runtime.receive(inbound('次のターンを待つ古い指示'))
          yield* stopConversation()
          yield* runtime.receive(inbound('/stop のあとの指示'))
          hold.release()
          yield* eventually('two turns completed', turnsEnded(2))
          yield* Effect.sleep('200 millis')
          const rows = yield* allInbound
          expect(rows.map((m) => [m.body, m.outcome])).toEqual([
            ['最初', 'answered'],
            ['次のターンを待つ古い指示', 'interrupted'],
            ['/stop のあとの指示', 'answered'],
          ])
          expect(rows[1]?.turnId).toBeNull()
          expect(yield* allTurns).toHaveLength(2)
        }),
      )
      expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
      expect(h.sandbox.alive()).toBe(0)
    })

    test('ターンが受信を読んだ後、割り当てる前に /stop が取り消した受信は、ターンに渡らない', async () => {
      const h = harness(() => say('答えてはいけない'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          const sql = yield* SqlClient.SqlClient
          // ターンの行を作った瞬間に /stop の取り消しが割り込んだことにする。取り消しは割り当てに失敗したトランザクションごと戻る。
          yield* sql`CREATE TRIGGER stop_lands BEFORE INSERT ON turns BEGIN UPDATE inbound_messages SET outcome = 'interrupted' WHERE turn_id IS NULL AND outcome IS NULL; END`
          yield* runtime.receive(inbound('取り消される'))
          yield* Effect.sleep('300 millis')
          expect(yield* allTurns).toHaveLength(0)
          expect((yield* allInbound).map((m) => m.turnId)).toEqual([null])
        }),
      )
      expect(h.sandbox.spawns).toHaveLength(0)
    })

    test('Agent の停止は、その Agent のすべての会話のターンと待ちの受信を止め、ほかの Agent には触れない', async () => {
      const h = harness(() => parked())
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('a の 1', { agent: 'a', room: 'r1' }))
          yield* runtime.receive(inbound('a の 2', { agent: 'a', room: 'r2' }))
          yield* runtime.receive(inbound('b の 1', { agent: 'b', room: 'r1' }))
          for (const n of [0, 1, 2]) yield* Effect.promise(() => h.sandbox.gate(n).reached('hold'))

          yield* stopAgent('a')
          yield* eventually(
            'a stopped',
            Effect.map(
              allTurns,
              (rows) => rows.filter((t) => t.state === 'interrupted').length === 2,
            ),
          )
          yield* Effect.sleep('100 millis')
          expect((yield* allTurns).map((t) => t.state).toSorted()).toEqual([
            'interrupted',
            'interrupted',
            'running',
          ])
        }),
      )
    })

    test('同じ要求を 2 度処理しても、やり直しは 1 回で、後から始まったターンを止めない', async () => {
      const h = harness((n) => (n === 0 ? say('答え') : parked()))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('最初'))
          yield* eventually('first completed', turnsEnded(1))
          const [session] = yield* allSessions
          const reset = {
            kind: 'reset',
            agent: 'test-agent',
            conversationId: session!.conversationId,
            sessionId: session!.id,
          } as const
          yield* addControlRequest(reset)
          yield* eventually(
            'first handled',
            Effect.map(listPendingControlRequests, (rows) => rows.length === 0),
          )
          yield* runtime.receive(inbound('新しい作業'))
          yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
          yield* addControlRequest(reset)
          yield* eventually(
            'both handled',
            Effect.map(listPendingControlRequests, (rows) => rows.length === 0),
          )
          yield* Effect.sleep('200 millis')
          expect((yield* allSessions).filter((s) => s.status === 'active')).toHaveLength(1)
          expect((yield* allTurns).filter((t) => t.maintenance === null)[1]?.state).toBe('running')
          h.sandbox.gate(1).release('hold')
          yield* eventually('second completed', turnsEnded(2))
        }),
      )
    })

    test('制限時間を超えたターンは /stop と同じ結果で、end_reason は timeout', async () => {
      const h = harness(() => parked('forever'), { turnTimeout: '300 millis' })
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('終わらない'))
          yield* eventually('interrupted', turnEnded('interrupted'))
          expect((yield* allTurns)[0]?.endReason).toBe('timeout')
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['interrupted'])
          yield* eventually(
            'notice delivered',
            Effect.map(allOutbound, (rows) => rows.length === 1 && rows[0]?.state === 'delivered'),
          )
        }),
      )
      expect(h.delivered.map((m) => m.kind)).toEqual(['notice'])
      expect(h.sandbox.spawns).toHaveLength(1)
      expect(h.sandbox.alive()).toBe(0)
    })

    describe('Credential Gateway の登録が戻らないとき', () => {
      for (const [label, endReason] of [
        ['/stop', 'stopped'],
        ['制限時間', 'timeout'],
      ] as const) {
        test(`${label} で interrupted になり、コンテナを起こさない`, async () => {
          const { entered, released, register } = pendingRegister()
          const h = harness(() => parked(), { register, turnTimeout: '300 millis' })
          try {
            await run(
              h,
              Effect.gen(function* () {
                const runtime = yield* Runtime
                yield* runtime.receive(inbound('作業'))
                yield* Effect.promise(() => entered.promise)
                if (endReason === 'stopped') yield* stopConversation()
                yield* eventually('interrupted', turnEnded('interrupted'))
                expect((yield* allTurns)[0]?.endReason).toBe(endReason)
                released.resolve()
                yield* Effect.sleep('200 millis')
                expect(h.sandbox.spawns).toHaveLength(0)
              }),
            )
          } finally {
            released.resolve()
          }
        })
      }
    })
  })
  describe('ツールの関所', () => {
    test('許可されたツール呼び出しは、ツールが動いた時点で tool_calls に記録されている', async () => {
      const h = harness(() => ({
        first: { steps: [write('Write', 'ran.txt', { file_path: 'a.txt' }), holdStep, doneStep] },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('書いて'))
          yield* atHold(h)
          expect(ran(yield* workspace(h))).toEqual(['ran.txt'])
          const [turn] = yield* allTurns
          const rows = yield* allToolCalls
          expect(rows).toHaveLength(1)
          expect(rows[0]).toMatchObject({ toolName: 'Write', turnId: turn!.id })
          expect(rows[0]?.toolUseId).toStartWith('toolu_')
          expect(JSON.parse(rows[0]!.inputSummary)).toEqual({ file_path: 'a.txt' })
          h.sandbox.gate(0).release('hold')
          yield* eventually('completed', turnsEnded(1))
        }),
      )
    })

    test('入力の要約は長い入力を切り詰める', async () => {
      const h = harness(() => ({
        first: {
          steps: [write('Write', 'ran.txt', { text: 'あ'.repeat(5000) }), holdStep, doneStep],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('長い'))
          yield* atHold(h)
          const [row] = yield* allToolCalls
          expect(row!.inputSummary.length).toBeLessThan(1000)
          expect(row!.inputSummary).toStartWith('{"text":"あああ')
          h.sandbox.gate(0).release('hold')
        }),
      )
    })

    test('tool_calls に書けないとき、ツールは動かない', async () => {
      const h = harness(() => ({
        first: { steps: [write('Write', 'ran.txt'), holdStep, doneStep] },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          const sql = yield* SqlClient.SqlClient
          yield* sql`DROP TABLE tool_calls`
          yield* runtime.receive(inbound('書けない'))
          yield* atHold(h)
          expect(ran(yield* workspace(h))).toEqual([])
          h.sandbox.gate(0).release('hold')
          yield* eventually('completed', turnsEnded(1))
        }),
      )
    })

    test('方針が deny のツールと禁止ツールは動かず、記録もされない', async () => {
      const h = harness(
        () => ({
          first: {
            steps: [
              write('Bash', 'denied.txt'),
              write('CronCreate', 'cron.txt'),
              write('CronSomethingNew', 'cron-prefix.txt'),
              write('ScheduleWakeup', 'wakeup.txt'),
              write('Monitor', 'monitor.txt'),
              write('Write', 'ok.txt'),
              holdStep,
              doneStep,
            ],
          },
        }),
        { policy: ({ toolName }) => (toolName === 'Bash' ? 'deny' : 'allow') },
      )
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('いろいろ'))
          yield* atHold(h)
          expect(ran(yield* workspace(h))).toEqual(['ok.txt'])
          expect((yield* allToolCalls).map((r) => r.toolName)).toEqual(['Write'])
          h.sandbox.gate(0).release('hold')
          yield* eventually('completed', turnsEnded(1))
        }),
      )
    })

    describe('ask', () => {
      test('承認依頼は長い入力も切らずに渡す', async () => {
        const { requests, onApprovalRequest } = asking()
        const command = `${'echo ok; '.repeat(500)}rm -rf /work`
        const h = harness(
          () => ({
            first: { steps: [write('Bash', 'ran.txt', { command }), holdStep, doneStep] },
          }),
          { policy: () => 'ask', onApprovalRequest },
        )
        await run(
          h,
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('長いコマンド'))
            yield* requested(requests)
            expect(requests[0]!.input).toEqual({ command })
            yield* runtime.answerApproval(requests[0]!.id, 'deny')
            yield* atHold(h)
            h.sandbox.gate(0).release('hold')
            yield* eventually('completed', turnsEnded(1))
          }),
        )
      })

      test('依頼が届き、allow でツールが動く。待つ間ターンは閉じず、返事は受信にならない', async () => {
        const { requests, onApprovalRequest } = asking()
        const h = harness(askScript, { policy: () => 'ask', onApprovalRequest })
        await run(
          h,
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('承認して'))
            yield* requested(requests)
            const [request] = requests
            const [session] = yield* allSessions
            const [turn] = yield* allTurns
            expect(request).toMatchObject({
              channel: 'chat',
              room: 'c1',
              sessionId: session!.id,
              turnId: turn!.id,
              toolName: 'Write',
            })
            expect(request!.input).toEqual({ file_path: 'ask.txt' })
            expect(request!.expiresAt.getTime()).toBeGreaterThan(Date.now())

            yield* Effect.sleep('200 millis')
            expect((yield* allTurns)[0]?.state).toBe('running')
            expect(ran(pathsOf(h, session!).workspaceDir)).toEqual([])
            expect(yield* allToolCalls).toHaveLength(0)
            expect(yield* runtime.answerApproval('unknown', 'allow')).toBe(false)

            const before = (yield* allInbound).length
            expect(yield* runtime.answerApproval(request!.id, 'allow')).toBe(true)
            yield* atHold(h)
            expect(ran(pathsOf(h, session!).workspaceDir)).toEqual(['ask.txt'])
            expect(yield* allToolCalls).toHaveLength(1)
            expect(yield* allInbound).toHaveLength(before)
            expect(yield* runtime.answerApproval(request!.id, 'allow')).toBe(false)
            h.sandbox.gate(0).release('hold')
            yield* eventually('completed', turnsEnded(1))
            expect(yield* allInbound).toHaveLength(before)
          }),
        )
      })

      test('deny ならツールは動かず、記録もされない', async () => {
        const { requests, onApprovalRequest } = asking()
        const h = harness(askScript, { policy: () => 'ask', onApprovalRequest })
        await run(
          h,
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('断る'))
            yield* requested(requests)
            expect(yield* runtime.answerApproval(requests[0]!.id, 'deny')).toBe(true)
            yield* atHold(h)
            expect(ran(yield* workspace(h))).toEqual([])
            expect(yield* allToolCalls).toHaveLength(0)
            h.sandbox.gate(0).release('hold')
            yield* eventually('completed', turnsEnded(1))
          }),
        )
      })

      test('答えが来ないまま時間切れになると deny になり、その後の答えは false', async () => {
        const { requests, onApprovalRequest } = asking()
        const h = harness(askScript, {
          policy: () => 'ask',
          onApprovalRequest,
          approvalTimeout: '300 millis',
        })
        await run(
          h,
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('放っておく'))
            yield* requested(requests)
            yield* atHold(h)
            expect(ran(yield* workspace(h))).toEqual([])
            expect(yield* allToolCalls).toHaveLength(0)
            expect(yield* runtime.answerApproval(requests[0]!.id, 'allow')).toBe(false)
            h.sandbox.gate(0).release('hold')
            yield* eventually('completed', turnsEnded(1))
          }),
        )
      })

      test('/stop で待ちが終わり、ターンは interrupted になる', async () => {
        const { requests, onApprovalRequest } = asking()
        const h = harness(askScript, { policy: () => 'ask', onApprovalRequest })
        await run(
          h,
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('待たせる'))
            yield* requested(requests)
            yield* stopConversation()
            yield* eventually('interrupted', turnEnded('interrupted'))
            expect((yield* allTurns)[0]?.endReason).toBe('stopped')
            expect(ran(yield* workspace(h))).toEqual([])
            expect(yield* allToolCalls).toHaveLength(0)
            expect(yield* runtime.answerApproval(requests[0]!.id, 'allow')).toBe(false)
          }),
        )
        expect(h.sandbox.alive()).toBe(0)
      })

      describe('依頼の通知が戻らないとき', () => {
        test('/stop の後の答えは false で、通知が戻ってもツールは動かない', async () => {
          const { ids, notified, onApprovalRequest } = hanging()
          const h = harness(askScript, { policy: () => 'ask', onApprovalRequest })
          try {
            await run(
              h,
              Effect.gen(function* () {
                const runtime = yield* Runtime
                yield* runtime.receive(inbound('待たせる'))
                yield* eventually(
                  'approval requested',
                  Effect.sync(() => ids.length === 1),
                )
                yield* stopConversation()
                yield* eventually('interrupted', turnEnded('interrupted'))
                expect(yield* runtime.answerApproval(ids[0]!, 'allow')).toBe(false)
                notified.resolve()
                yield* Effect.sleep('200 millis')
                expect(yield* allToolCalls).toHaveLength(0)
                expect(ran(yield* workspace(h))).toEqual([])
              }),
            )
          } finally {
            notified.resolve()
          }
        })

        test('時間切れで deny になり、その後の答えは false', async () => {
          const { ids, notified, onApprovalRequest } = hanging()
          const h = harness(askScript, {
            policy: () => 'ask',
            onApprovalRequest,
            approvalTimeout: '300 millis',
          })
          try {
            await run(
              h,
              Effect.gen(function* () {
                const runtime = yield* Runtime
                yield* runtime.receive(inbound('放っておく'))
                yield* atHold(h).pipe(Effect.timeout('2 seconds'))
                expect(ran(yield* workspace(h))).toEqual([])
                expect(yield* runtime.answerApproval(ids[0]!, 'allow')).toBe(false)
                h.sandbox.gate(0).release('hold')
                yield* eventually('completed', turnsEnded(1))
              }),
            )
          } finally {
            notified.resolve()
          }
        })
      })
    })
  })

  describe('送るツール', () => {
    test('progress を 1 回、最後の文は final を 1 回だけ書いて配達する', async () => {
      const h = harness(() => ({
        first: { steps: [send('途中経過'), { kind: 'say', text: '最後の文' }] },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('やって'))
          yield* deliveredRows(2)
          expect((yield* allOutbound).map((r) => r.kind)).toEqual(['progress', 'final'])
        }),
      )
      expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([
        ['progress', '途中経過'],
        ['final', '最後の文'],
      ])
    })

    test('progress はターンごとに 20 件までで、21 件目からは保存も配達もされず、ツールがエラーを返す', async () => {
      const h = harness(() => ({
        first: {
          steps: [
            ...Array.from({ length: 22 }, (_, i) => send(`経過${i + 1}`)),
            { kind: 'say', text: '最後の文' },
          ],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('たくさん送る'))
          yield* deliveredRows(21)
          yield* Effect.sleep('100 millis')
          const kinds = (yield* allOutbound).map((r) => r.kind)
          expect(kinds.filter((k) => k === 'progress')).toHaveLength(20)
          expect(kinds.filter((k) => k === 'final')).toHaveLength(1)
          expect(yield* toolResultErrors(h)).toHaveLength(2)
        }),
      )
      expect(h.delivered.filter((m) => m.kind === 'progress').at(-1)?.body).toBe('経過20')
    })

    test('並んだ send_message でも、progress は 20 件を超えない', async () => {
      const h = harness(() => ({
        first: {
          steps: [
            { kind: 'parallel', tools: Array.from({ length: 30 }, (_, i) => send(`並び${i}`)) },
            { kind: 'say', text: '最後の文' },
          ],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('並べて送る'))
          yield* deliveredRows(21)
          yield* Effect.sleep('100 millis')
          expect((yield* allOutbound).filter((r) => r.kind === 'progress')).toHaveLength(20)
          expect(yield* toolResultErrors(h)).toHaveLength(10)
        }),
      )
    })

    test('同じツール呼び出しの id で 2 度呼ばれても、progress は 1 つ', async () => {
      const h = harness(() => ({
        first: {
          steps: [
            send('途中経過', { id: 'toolu_dup' }),
            send('途中経過', { id: 'toolu_dup' }),
            { kind: 'say', text: '最後の文' },
          ],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('二度呼ぶ'))
          yield* deliveredRows(2)
          yield* Effect.sleep('100 millis')
          expect((yield* allOutbound).map((r) => r.kind)).toEqual(['progress', 'final'])
        }),
      )
      expect(h.delivered.map((m) => m.kind)).toEqual(['progress', 'final'])
    })

    test('_meta に id が無ければツールのエラーになり、送信は書かれない', async () => {
      const h = harness(() => ({
        first: { steps: [send('届かない', { dropMeta: true }), { kind: 'say', text: '最後の文' }] },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('メタ無し'))
          yield* deliveredRows(1)
          expect((yield* allOutbound).map((r) => r.kind)).toEqual(['final'])
          expect(yield* toolResultErrors(h)).toHaveLength(1)
        }),
      )
    })
  })
  describe('見送り', () => {
    const reasoning = { kind: 'say', text: '返事は要らないと判断しました' } as const
    const settled = Effect.gen(function* () {
      yield* eventually('turn completed', turnsEnded(1))
      yield* Effect.sleep('100 millis')
    })

    test('最後の文を送らず、受信は skipped で、ターンは正常に終わる', async () => {
      const h = harness(() => ({ first: { steps: [skip('締めの言葉'), reasoning] } }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('ありがとう'))
          yield* settled
          expect(yield* allOutbound).toEqual([])
          const [row] = yield* allInbound
          expect(row).toMatchObject({ outcome: 'skipped', answeredAt: null })
          expect((yield* allTurns).map((t) => [t.state, t.endReason])).toEqual([
            ['completed', null],
          ])
          expect((yield* allToolCalls).map((c) => [c.toolName, c.inputSummary])).toEqual([
            ['mcp__kurumi__skip_reply', '{"reason":"締めの言葉"}'],
          ])
        }),
      )
      expect(h.delivered).toEqual([])
    })

    test('途中経過は取り消さず、最後の文だけを送らない', async () => {
      const h = harness(() => ({ first: { steps: [send('途中経過'), skip(), reasoning] } }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('ありがとう'))
          yield* settled
          expect((yield* allOutbound).map((r) => [r.kind, r.state])).toEqual([
            ['progress', 'delivered'],
          ])
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['skipped'])
        }),
      )
      expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([['progress', '途中経過']])
    })

    test('同じやり取りで何度呼んでも、並んで呼んでも、印を立てるだけで壊れない', async () => {
      const h = harness(() => ({
        first: {
          steps: [skip(), { kind: 'parallel', tools: [skip('a'), skip('b')] }, skip(), reasoning],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('ありがとう'))
          yield* settled
          expect(yield* allOutbound).toEqual([])
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['skipped'])
          expect(yield* toolResultErrors(h)).toEqual([])
          expect(yield* allToolCalls).toHaveLength(4)
        }),
      )
    })

    test('ポリシーが全部を拒むか尋ねる設定でも、承認依頼を出さずに許す', async () => {
      const { requests, onApprovalRequest } = asking()
      const h = harness(() => ({ first: { steps: [skip(), reasoning] } }), {
        policy: () => 'ask',
        onApprovalRequest,
      })
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('ありがとう'))
          yield* settled
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['skipped'])
        }),
      )
      expect(requests).toEqual([])
    })

    test('CLI へ渡す道具の一覧で、skip_reply は最初から読み込む印を持つ', async () => {
      const h = harness(() => say('答え'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('調べて'))
          yield* eventually('completed', turnsEnded(1))
        }),
      )
      const tools = z
        .object({
          toolsListResult: z.object({
            tools: z.array(
              z.object({ name: z.string(), _meta: z.record(z.string(), z.unknown()).optional() }),
            ),
          }),
        })
        .parse(initialization(h)?.sdkMcpServerManifests?.['kurumi']).toolsListResult.tools
      expect(tools.find((t) => t.name === 'skip_reply')?.['_meta']).toMatchObject({
        'anthropic/alwaysLoad': true,
      })
    })

    test('見送らないやり取りは今のとおり最後の文を送り、受信は answered', async () => {
      const h = harness(() => say('答え'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('調べて'))
          yield* eventually('turn completed', turnsEnded(1))
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['answered'])
        }),
      )
      expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([['final', '答え']])
    })

    test('ターンの中で最初のやり取りだけ見送ると、その受信だけが skipped になり、押し込みへの答えは送る', async () => {
      const h = pushedAfterHold([skip(), reasoning], [{ kind: 'say', text: '二つ目の答え' }])
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('ありがとう'))
          yield* atHold(h)
          yield* runtime.receive(inbound('もう一つ'))
          h.sandbox.gate(0).release('hold')
          yield* eventually('turn completed', turnsEnded(1))
          yield* deliveredRows(1)
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['skipped', 'answered'])
        }),
      )
      expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([['final', '二つ目の答え']])
    })

    test('ターンの中で押し込みだけ見送ると、最初の受信への答えは送り、見送りの印は次のやり取りへ持ち越さない', async () => {
      const h = pushedAfterHold([{ kind: 'say', text: '一つ目の答え' }], [skip(), reasoning])
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('調べて'))
          yield* atHold(h)
          yield* runtime.receive(inbound('ありがとう'))
          h.sandbox.gate(0).release('hold')
          yield* eventually('turn completed', turnsEnded(1))
          yield* deliveredRows(1)
          yield* Effect.sleep('100 millis')
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['answered', 'skipped'])
          expect((yield* allOutbound).map((r) => r.body)).toEqual(['一つ目の答え'])
        }),
      )
    })

    test('見送りを決めた後に割り込んだ受信があるやり取りは、最後の文を送り、受信は answered になる', async () => {
      const h = pushedAfterHold(
        [skip(), { kind: 'fold' }, { kind: 'say', text: '割り込みへの答え' }],
        [],
      )
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('ありがとう'))
          yield* atHold(h)
          yield* runtime.receive(inbound('やっぱりこれも調べて'))
          yield* pushReachedCli(h, 'やっぱりこれも調べて')
          h.sandbox.gate(0).release('hold')
          yield* eventually('turn completed', turnsEnded(1))
          yield* deliveredRows(1)
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['answered', 'answered'])
        }),
      )
      expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([['final', '割り込みへの答え']])
    })

    test('見送りを決める前に読み終えた押し込みだけが同じやり取りにあるなら、今のとおり全部が skipped になる', async () => {
      const h = pushedAfterHold([{ kind: 'fold' }, skip(), reasoning], [])
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('ありがとう'))
          yield* atHold(h)
          yield* runtime.receive(inbound('以上です'))
          yield* pushReachedCli(h, '以上です')
          h.sandbox.gate(0).release('hold')
          yield* settled
          expect(yield* allOutbound).toEqual([])
          expect((yield* allInbound).map((m) => m.outcome)).toEqual(['skipped', 'skipped'])
        }),
      )
      expect(h.delivered).toEqual([])
    })
  })

  describe('Credential Gateway の取り消し', () => {
    test('完了したターンは、登録した token をちょうど 1 度取り消す', async () => {
      const h = harness(() => say('答え'))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('作業'))
          yield* eventually('completed', turnsEnded(1))
          yield* revokedOnce(h)
        }),
      )
    })

    test('/stop で止めたターンも取り消す', async () => {
      const h = harness(() => parked())
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('作業'))
          yield* atHold(h)
          yield* stopConversation()
          yield* eventually('interrupted', turnEnded('interrupted'))
          yield* revokedOnce(h)
        }),
      )
    })

    test('時間切れのターンも取り消す', async () => {
      const h = harness(() => parked(), { turnTimeout: '300 millis' })
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('作業'))
          yield* eventually('interrupted', turnEnded('interrupted'))
          yield* revokedOnce(h)
        }),
      )
    })

    test('失敗したターンも取り消す', async () => {
      const h = harness(() => ({
        first: { finish: { isError: true, terminalReason: 'api_error' } },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('作業'))
          yield* eventually(
            'failed',
            Effect.map(allTurns, (rows) => rows[0]?.state === 'failed'),
          )
          yield* revokedOnce(h)
        }),
      )
    })

    test('サンドボックスが異常終了したターンも取り消す', async () => {
      const h = harness(() => ({ first: { steps: [{ kind: 'crash', code: 1 }] } }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('作業'))
          yield* eventually('interrupted', turnEnded('interrupted'))
          yield* revokedOnce(h)
        }),
      )
    })

    test('register が戻らないまま /stop されても取り消す', async () => {
      const { entered, released, register } = pendingRegister()
      const h = harness(() => parked(), { register })
      try {
        await run(
          h,
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('作業'))
            yield* Effect.promise(() => entered.promise)
            yield* stopConversation()
            yield* eventually('interrupted', turnEnded('interrupted'))
            yield* revokedOnce(h)
          }),
        )
      } finally {
        released.resolve()
      }
    })
  })
})
