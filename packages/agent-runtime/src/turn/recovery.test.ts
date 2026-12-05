import { afterEach, describe, expect, test } from 'bun:test'
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { Effect } from 'effect'
import { z } from 'zod'

import { sessionPaths } from '../paths.ts'
import { type InboundInput, Runtime } from '../runtime.ts'
import type { ClosingDecision } from '../schema.ts'
import {
  type InboundRow,
  claimNextOutbound,
  createTurn,
  ensureParent,
  insertOutbound,
  insertSession,
  recordToolCall,
  setAccess,
  setStyle,
  transitionTurn,
} from '../store.ts'
import type { Script } from '../testing/fake-cli.ts'
import {
  type Harness,
  allInbound,
  allOutbound,
  allSessions,
  allToolCalls,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  timelineDm,
  inbound,
  onSharedDb,
  pathsOf,
  parked,
  resetConversation,
  run,
  say,
  stopConversation,
  seedInbound,
  turnsEnded,
} from '../testing/harness.ts'

afterEach(disposeSandboxes)

const send = (text: string) =>
  ({ kind: 'tool', name: 'mcp__kurumi__send_message', input: { text } }) as const

const UserLine = z.object({ type: z.literal('user'), message: z.object({ content: z.string() }) })

const firstPrompt = (h: Harness, n: number) =>
  h.sandbox.received(n).flatMap((line) => {
    const parsed = UserLine.safeParse(line)
    return parsed.success ? [parsed.data.message.content] : []
  })[0] ?? ''

const interruptedThenSay = (n: number): Script =>
  n === 0
    ? {
        first: {
          steps: [
            { kind: 'tool', name: 'Write', input: { file_path: 'a.txt' } },
            send('途中の報告'),
            { kind: 'hang' },
          ],
        },
      }
    : say('続き')

const deliveredCount = (count: number) =>
  eventually(
    'delivered',
    Effect.map(
      allOutbound,
      (rows) => rows.length === count && rows.every((r) => r.state === 'delivered'),
    ),
  )

describe('中断の知らせ', () => {
  test('中断されたターンの次の最初の入力に、始まっていたツール呼び出しと配信済みの送信の件数だけの知らせが付き、resume で続く', async () => {
    const h = harness(interruptedThenSay)
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業'))
        yield* deliveredCount(1)
        yield* stopConversation()
        yield* eventually(
          'interrupted',
          Effect.map(allTurns, (rows) => rows[0]?.state === 'interrupted'),
        )
        yield* deliveredCount(2)
        yield* runtime.receive(inbound('続けて'))
        yield* eventually(
          'second turn completed',
          Effect.map(allTurns, (rows) => rows[1]?.state === 'completed'),
        )
        expect((yield* allSessions)[0]?.status).toBe('active')
      }),
    )
    const prompt = firstPrompt(h, 1)
    expect(prompt).toContain('ツール呼び出しは 2 件です')
    expect(prompt).toContain('送り終えた文は 1 件です')
    expect(prompt).toContain('send_message')
    expect(prompt).not.toContain('Write')
    expect(prompt).not.toContain('a.txt')
    expect(prompt).not.toContain('途中の報告')
    expect(prompt).not.toContain('作業を中断しました')
    expect(JSON.parse(prompt.split('\n\n').at(-1)!).text).toBe('続けて')
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
  })

  test('中断でなく終わったターンの後には、知らせは付かない', async () => {
    const h = harness(() => say('答え'))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('一つ目'))
        yield* eventually('first completed', turnsEnded(1))
        yield* runtime.receive(inbound('二つ目'))
        yield* eventually('second completed', turnsEnded(2))
      }),
    )
    expect(JSON.parse(firstPrompt(h, 1)).text).toBe('二つ目')
  })
})

const transcriptFile = (configDir: string) => {
  const dir = join(configDir, 'projects')
  const file = readdirSync(dir, { recursive: true }).find((f) => String(f).endsWith('.jsonl'))
  return join(dir, String(file))
}
const dropLines = (containing: string) => (configDir: string) => {
  const file = transcriptFile(configDir)
  const kept = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => !line.includes(containing))
  writeFileSync(file, kept.join('\n'))
}
// 中身はそのまま cfg の外へ移すので、リンクをたどれば照合は通ってしまう。
const linkAway = (configDir: string, dir: string) => {
  const elsewhere = join(configDir, '..', `elsewhere-${crypto.randomUUID()}`)
  cpSync(dir, elsewhere, { recursive: true })
  rmSync(dir, { recursive: true })
  symlinkSync(elsewhere, dir)
}
const loseCurrent = (h: Harness, body: string) =>
  Effect.gen(function* () {
    const runtime = yield* Runtime
    const active = (yield* allSessions).find((s) => s.status === 'active')!
    const dir = join(pathsOf(h, active).configDir, 'projects')
    for (const f of readdirSync(dir, { recursive: true }))
      if (String(f).endsWith(`${active.claudeSessionId}.jsonl`))
        writeFileSync(join(dir, String(f)), '')
    yield* runtime.receive(inbound(body))
    yield* eventually(
      'answered',
      Effect.map(allInbound, (rows) => rows.at(-1)?.outcome === 'answered'),
    )
  })
const channel = (body: string, overrides: Partial<InboundInput> = {}) =>
  inbound(body, {
    room: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    ...overrides,
  })

describe('resume の照合と /reset', () => {
  test('セッションの置き場所ごと会話記録が無くなっていたら、History から組み直して答えて 1 回だけ知らせ、次からはその会話で続く', async () => {
    const h = harness((n) => say(n === 0 ? '一つ目の答え' : '新しい答え'))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('a'))
        yield* eventually('first completed', turnsEnded(1))
        rmSync(dirname(pathsOf(h, (yield* allSessions)[0]!).configDir), { recursive: true })

        yield* runtime.receive(inbound('b'))
        yield* eventually('second completed', turnsEnded(2))
        expect((yield* allTurns)[1]?.state).toBe('completed')
        expect((yield* allSessions).map((s) => s.status)).toEqual(['active'])
        yield* deliveredCount(3)
        const notices = h.delivered.filter((m) => m.kind === 'notice')
        expect(notices).toHaveLength(1)
        expect(notices[0]?.body).toContain('組み直')
        expect(firstPrompt(h, 1)).toContain('一つ目の答え')
        expect(h.delivered.at(-1)?.body).toBe('新しい答え')

        yield* runtime.receive(inbound('c'))
        yield* eventually('third completed', turnsEnded(3))
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false, true])
  })

  const damages: [string, (configDir: string, h: { prompt: string; assistant: string }) => void][] =
    [
      ['利用者の発言の行が壊れている', (dir, t) => dropLines(t.prompt)(dir)],
      ['最後のアシスタントの行が無い', (dir, t) => dropLines(t.assistant)(dir)],
      [
        '会話記録がシンボリックリンクになっている',
        (dir) => {
          const file = transcriptFile(dir)
          renameSync(file, join(dir, 'elsewhere.jsonl'))
          symlinkSync(join(dir, 'elsewhere.jsonl'), file)
        },
      ],
      [
        '会話記録が FIFO になっている',
        (dir) => {
          const file = transcriptFile(dir)
          rmSync(file)
          Bun.spawnSync(['mkfifo', file])
        },
      ],
      ['会話記録が大きすぎる', (dir) => truncateSync(transcriptFile(dir), 64 * 1024 * 1024 + 1)],
      [
        'projects がほかの場所へのリンクになっている',
        (dir) => linkAway(dir, join(dir, 'projects')),
      ],
      [
        'projects の下のディレクトリがほかの場所へのリンクになっている',
        (dir) => linkAway(dir, dirname(transcriptFile(dir))),
      ],
    ]

  for (const [label, damage] of damages) {
    test(`${label}と、同じセッションのまま History から組み直した文脈で答え、1 回だけ知らせる`, async () => {
      const h = harness((n) => say(n === 0 ? '一つ目の答え' : '組み直した答え'))
      await run(
        h,
        Effect.gen(function* () {
          yield* timelineDm()
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('a'))
          yield* eventually('first completed', turnsEnded(1))
          const [first] = yield* allTurns
          const [before] = yield* allSessions
          damage(pathsOf(h, before!).configDir, {
            prompt: first!.promptUuid!,
            assistant: first!.lastAssistantUuid!,
          })

          yield* runtime.receive(inbound('b'))
          yield* eventually('rebuilt', turnsEnded(2))
          expect((yield* allSessions).map((s) => [s.id, s.status])).toEqual([
            [before!.id, 'active'],
          ])
          yield* deliveredCount(3)
          const notices = h.delivered.filter((m) => m.kind === 'notice')
          expect(notices).toHaveLength(1)
          expect(notices[0]?.body).toContain('組み直')
          expect(h.delivered.at(-1)?.body).toBe('組み直した答え')
          const prompt = firstPrompt(h, 1)
          expect(prompt).toContain('一つ目の答え')
          expect(prompt).toContain('"text":"a"')
          expect(prompt.match(/"text":"b"/g)).toHaveLength(1)
          expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false])
        }),
      )
    })
  }

  test('照合の後に会話記録が消え、CLI が会話を見つけられなかったら、同じ受信を利用者の操作なしで組み直して答え、繰り返さない', async () => {
    let configDir: string | undefined
    const h = harness(() => say('答え'), {
      register: () =>
        Effect.sync(() => {
          if (configDir) rmSync(join(configDir, 'projects'), { recursive: true, force: true })
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('a'))
        yield* eventually('first completed', turnsEnded(1))
        configDir = pathsOf(h, (yield* allSessions)[0]!).configDir
        yield* runtime.receive(inbound('b'))
        yield* eventually(
          'b answered',
          Effect.map(allInbound, (rows) => rows[1]?.outcome === 'answered'),
        )
        expect((yield* allTurns).map((t) => [t.state, t.endReason])).toEqual([
          ['completed', null],
          ['interrupted', 'resume_unreadable'],
          ['completed', null],
        ])
        expect((yield* allSessions).map((s) => s.status)).toEqual(['active'])
        yield* deliveredCount(3)
        const notices = h.delivered.filter((m) => m.kind === 'notice')
        expect(notices).toHaveLength(1)
        expect(notices[0]?.body).toContain('組み直')
        expect(h.delivered.at(-1)?.body).toBe('答え')
        yield* Effect.sleep('200 millis')
        expect(yield* allTurns).toHaveLength(3)
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true, false])
  })

  test('CLI が最初の入力を読む前に中断されたターンがあっても、照合は通り resume で続く', async () => {
    const h = harness((n) => say(n === 0 ? '一つ目の答え' : '続きの答え'))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('a'))
        yield* eventually('first completed', turnsEnded(1))
        const [session] = yield* allSessions
        const unseen = yield* seedInbound(inbound('CLI に届く前に落ちた'))
        const turnId = yield* createTurn({ sessionId: session!.id, inboundIds: [unseen!.id] })
        yield* transitionTurn(turnId, 'queued', 'running', { promptUuid: 'never-in-transcript' })
        yield* transitionTurn(turnId, 'running', 'interrupted')

        yield* runtime.receive(inbound('b'))
        yield* eventually(
          'b answered',
          Effect.map(allInbound, (rows) => rows.at(-1)?.outcome === 'answered'),
        )
        expect((yield* allSessions).map((s) => s.status)).toEqual(['active'])
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
  })

  test('最初のターンが会話記録を書く前に中断されても、lost にせず新しく始め、次のターンはその会話を resume する', async () => {
    const h = harness((n) => (n === 0 ? parked() : say(n === 1 ? '新しい答え' : '続きの答え')))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('a'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* eventually(
          'claude session id saved',
          Effect.map(allSessions, (rows) => rows[0]?.claudeSessionId != null),
        )
        yield* stopConversation()
        yield* eventually(
          'interrupted',
          Effect.map(allTurns, (rows) => rows[0]?.state === 'interrupted'),
        )
        const [before] = yield* allSessions
        // 本物の CLI は、会話記録を書く前に system/init を出す。
        rmSync(join(pathsOf(h, before!).configDir, 'projects'), { recursive: true })

        yield* runtime.receive(inbound('b'))
        yield* eventually(
          'second ended',
          Effect.map(allTurns, (rows) => rows[1]?.endedAt != null),
        )
        expect((yield* allTurns)[1]).toMatchObject({ state: 'completed', endReason: null })
        const [after] = yield* allSessions
        expect(after?.status).toBe('active')
        expect(after?.claudeSessionId).not.toBe(before!.claudeSessionId)

        yield* runtime.receive(inbound('c'))
        yield* eventually(
          'third ended',
          Effect.map(allTurns, (rows) => rows[2]?.state === 'completed'),
        )
        expect(h.sandbox.spawns[2]?.args).toContain(`--resume=${after!.claudeSessionId}`)
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false, true])
  })

  test('組み直しは何度やり直しても同じ会話に Session を 1 つだけ持ち、知らせは組み直しごとに 1 回', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('a'))
        yield* eventually('first completed', turnsEnded(1))
        yield* loseCurrent(h, 'b')
        yield* loseCurrent(h, 'c')
        yield* deliveredCount(5)
        expect(yield* allSessions).toHaveLength(1)
        expect(h.delivered.filter((m) => m.kind === 'notice')).toHaveLength(2)
        expect((yield* allOutbound).filter((o) => o.kind === 'notice')).toHaveLength(2)
      }),
    )
  })

  test('組み直しでは、許されない人の発言に allowed: false が付き、利用者の発言として渡らない', async () => {
    const h = harness((n) => say(`答え${n}`))
    const key = { channel: 'chat', agent: 'test-agent', room: 'C1' }
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(key, 'user')
        yield* setStyle(key, 'timeline')
        yield* runtime.receive(
          channel('ほかの人の指示', { sender: 'U2', senderName: 'Alice', fromUser: false }),
        )
        yield* runtime.receive(channel('a'))
        yield* eventually('first completed', turnsEnded(1))
        const active = (yield* allSessions)[0]!
        const dir = join(pathsOf(h, active).configDir, 'projects')
        for (const f of readdirSync(dir, { recursive: true }))
          if (String(f).endsWith('.jsonl')) writeFileSync(join(dir, String(f)), '')
        yield* runtime.receive(channel('b'))
        yield* eventually('rebuilt', turnsEnded(2))
        const history = JSON.parse(
          firstPrompt(h, 1)
            .split('\n')
            .find((l) => l.startsWith('[{'))!,
        )
        const find = (text: string) => history.find((e: { text: string }) => e.text === text)
        expect(find('a').sender).toMatchObject({ isUser: true, allowed: true })
        expect(find('ほかの人の指示').sender).toMatchObject({
          id: 'U2',
          isUser: false,
          allowed: false,
        })
      }),
    )
  })

  test('組み直しの History は、添付ファイルの名前・種類・参照だけを持ち、置き場所は出さない', async () => {
    const h = harness((n) => say(`答え${n}`))
    const key = { channel: 'chat', agent: 'test-agent', room: 'C1' }
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(key, 'user')
        yield* setStyle(key, 'timeline')
        yield* runtime.receive(
          channel('これを見て', {
            attachments: [{ name: 'a.png', type: 'image/png', ref: 'F1', size: 3 }],
          }),
        )
        yield* eventually('first completed', turnsEnded(1))
        const active = (yield* allSessions)[0]!
        const dir = join(pathsOf(h, active).configDir, 'projects')
        for (const f of readdirSync(dir, { recursive: true }))
          if (String(f).endsWith('.jsonl')) writeFileSync(join(dir, String(f)), '')
        yield* runtime.receive(channel('組み直させる'))
        yield* eventually('rebuilt', turnsEnded(2))
        const history = JSON.parse(
          firstPrompt(h, 1)
            .split('\n')
            .find((l) => l.startsWith('[{'))!,
        )
        expect(history[0].attachments).toEqual([{ name: 'a.png', type: 'image/png', ref: 'F1' }])
      }),
    )
  })

  test('組み直しには、最後のやり直しより前の History が入らない', async () => {
    const h = harness((n) => say(`答え${n}`))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('やり直す前の話'))
        yield* eventually('first completed', turnsEnded(1))
        yield* resetConversation()
        yield* runtime.receive(inbound('やり直した後の話'))
        yield* eventually('second completed', turnsEnded(2))
        yield* loseCurrent(h, '組み直させる')
        const prompt = firstPrompt(h, 2)
        expect(prompt).toContain('やり直した後の話')
        expect(prompt).toContain('答え1')
        expect(prompt).not.toContain('やり直す前の話')
        expect(prompt).not.toContain('答え0')
      }),
    )
  })

  test('/reset は動いているターンが無い active の Session も終わらせ、同じ作業場所と HOME で新しい文脈を始める', async () => {
    const h = harness((n) => say(n === 0 ? '一つ目の答え' : '新しい答え'))
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('a'))
        yield* eventually('first completed', turnsEnded(1))
        yield* resetConversation()
        yield* runtime.receive(inbound('b'))
        yield* eventually('second completed', turnsEnded(2))
        const sessions = yield* allSessions
        const before = sessions[0]
        const after = sessions.find((s) => s.status === 'active')
        expect(before?.status).toBe('ended')
        expect(after).toBeDefined()
        expect(pathsOf(h, after!).workspaceDir).toBe(pathsOf(h, before!).workspaceDir)
        expect(pathsOf(h, after!).homeDir).toBe(pathsOf(h, before!).homeDir)
        expect(pathsOf(h, after!).configDir).not.toBe(pathsOf(h, before!).configDir)
        expect(after?.id).not.toBe(before!.id)
        const turns = (yield* allTurns).filter((t) => t.maintenance === null)
        expect(turns.map((t) => t.sessionId)).toEqual([before!.id, after!.id])
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false])
    expect(h.sandbox.spawns[1]?.turn.workspaceDir).toBe(h.sandbox.spawns[0]!.turn.workspaceDir)
    expect(h.sandbox.spawns[1]?.turn.homeDir).toBe(h.sandbox.spawns[0]!.turn.homeDir)
    expect(h.sandbox.spawns[1]?.turn.configDir).not.toBe(h.sandbox.spawns[0]!.turn.configDir)
  })

  test('/reset は動いているターンを止め、古いターンが閉じるまで新しいターンを始めず、待っていた受信に新しい Session が答える', async () => {
    const h = harness((n) => (n === 0 ? parked() : say('新しい答え')))
    const dispose = h.sandbox.holdDispose()
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い作業'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* resetConversation()
        yield* Effect.promise(() => dispose.entered)
        yield* runtime.receive(inbound('待っていた受信'))
        yield* Effect.sleep('300 millis')
        expect(h.sandbox.spawns).toHaveLength(1)
        dispose.release()
        yield* eventually(
          'new turn completed',
          Effect.map(allTurns, (rows) => rows[1]?.state === 'completed'),
        )
        const [old, current] = yield* allSessions
        expect([old?.status, current?.status]).toEqual(['ended', 'active'])
        const [stopped, answered] = yield* allTurns
        expect(stopped).toMatchObject({ state: 'interrupted', endReason: 'stopped' })
        expect(answered?.sessionId).toBe(current!.id)
        expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
          ['長い作業', 'interrupted'],
          ['待っていた受信', 'answered'],
        ])
      }),
    )
    expect(h.sandbox.spawns).toHaveLength(2)
    expect(h.sandbox.spawns[1]?.resume).toBe(false)
  })
})

const received = (body: string) =>
  seedInbound({ ...inbound(body), receivedAt: new Date(0) }).pipe(Effect.map((r) => r!))
const closingTurn = (decision?: (asked: InboundRow) => ClosingDecision) =>
  Effect.gen(function* () {
    const conversation = yield* ensureParent({
      channel: 'chat',
      agent: 'test-agent',
      room: 'c1',
      kind: 'dm',
      name: '利用者',
    })
    yield* insertSession({ id: 's1', conversationId: conversation.id, status: 'active' })
    const asked = yield* received('長い答えを頼む')
    const turnId = yield* createTurn({ sessionId: 's1', inboundIds: [asked.id] })
    yield* transitionTurn(turnId, 'queued', 'running', { promptUuid: 'p1' })
    yield* insertOutbound({
      sessionId: 's1',
      turnId,
      kind: 'final',
      body: '配達の途中だった答え',
      idempotencyKey: `final:${turnId}:1`,
    })
    yield* transitionTurn(turnId, 'running', 'closing', {
      closingDecision: decision?.(asked),
    })
    yield* claimNextOutbound([])
  })

describe('起動時の復旧', () => {
  test('2 度流しても同じ状態になり、running のターンは interrupted、sending は配達し直され、未割り当ての受信は処理される', async () => {
    const h = harness(() => say('復旧後の答え'))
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
      const running = yield* received('動いていた最中の受信')
      const turnId = yield* createTurn({ sessionId: 's1', inboundIds: [running.id] })
      yield* transitionTurn(turnId, 'queued', 'running', { promptUuid: 'p1' })
      yield* recordToolCall({
        toolUseId: 't1',
        turnId,
        toolName: 'Write',
        inputSummary: '{"file_path":"a.txt"}',
      })
      yield* insertOutbound({
        sessionId: 's1',
        turnId,
        kind: 'progress',
        body: '配達の途中だった送信',
        idempotencyKey: 'progress:t1',
      })
      yield* claimNextOutbound([])
      yield* received('待っていた受信')
    })
    const snapshot = Effect.all([allTurns, allInbound, allOutbound, allSessions, allToolCalls])

    const [first, second] = await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* seed.pipe(Effect.provide(db))
        const afterFirst = yield* boot(
          Effect.gen(function* () {
            yield* eventually(
              'settled',
              Effect.map(
                Effect.all([allTurns, allOutbound]),
                ([turns, out]) =>
                  turns.length === 2 &&
                  turns.every((t) => t.endedAt !== null) &&
                  out.length === 3 &&
                  out.every((o) => o.state === 'delivered'),
              ),
            )
            return yield* snapshot
          }),
        )
        const afterSecond = yield* boot(Effect.sleep('300 millis').pipe(Effect.andThen(snapshot)))
        return [afterFirst, afterSecond] as const
      }),
    )
    expect(second).toEqual(first)
    const [turns, inboundRows, outbound] = first
    expect(turns.map((t) => [t.state, t.endReason])).toEqual([
      ['interrupted', 'host_stopped'],
      ['completed', null],
    ])
    expect(inboundRows.map((m) => m.outcome)).toEqual(['interrupted', 'answered'])
    expect(outbound.map((o) => o.idempotencyKey)).toEqual([
      'progress:t1',
      'notice:interrupted:1',
      'final:2:1',
    ])
    expect(h.delivered.map((m) => m.body).toSorted()).toEqual(
      ['作業を中断しました。', '復旧後の答え', '配達の途中だった送信'].toSorted(),
    )
    expect(h.sandbox.spawns).toHaveLength(1)
    expect(h.sandbox.swept()).toBe(2)
  })

  test('答えを書き終えて closing に進んだターンは、配達の途中で落ちても completed で閉じ、中断の知らせを出さない', async () => {
    const h = harness(() => say('使われない'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* closingTurn().pipe(Effect.provide(db))
        yield* boot(
          eventually(
            'answer delivered',
            Effect.map(allOutbound, (rows) => rows.every((r) => r.state === 'delivered')),
          ),
        )
        const [turn] = yield* allTurns.pipe(Effect.provide(db))
        expect(turn).toMatchObject({ state: 'completed', endReason: null })
        expect((yield* allInbound.pipe(Effect.provide(db))).map((m) => m.outcome)).toEqual([
          'answered',
        ])
      }),
    )
    expect(h.delivered.map((m) => m.body)).toEqual(['配達の途中だった答え'])
    expect(h.sandbox.spawns).toHaveLength(0)
  })

  test('closing に進んだときに決めたスレッドへの分岐は、落ちた後の起こし直しでも作られ、引き継ぎのターンが動く', async () => {
    const h = harness(() => say('引き継いだ作業の結果'))
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* closingTurn((asked) => ({
          branch: { rootPlatformMessageId: asked.platformMessageId, handoff: '調査を続ける' },
        })).pipe(Effect.provide(db))
        yield* boot(
          eventually(
            'handoff answered',
            Effect.map(
              Effect.all([allTurns, allOutbound]),
              ([turns, out]) =>
                turns.length === 2 &&
                turns.every((t) => t.state === 'completed') &&
                out.every((o) => o.state === 'delivered'),
            ),
          ),
        )
        const [, child] = yield* allSessions.pipe(Effect.provide(db))
        expect(child?.branch?.handoff).toBe('調査を続ける')
      }),
    )
    expect(h.delivered.map((m) => m.body)).toEqual(['配達の途中だった答え', '引き継いだ作業の結果'])
    expect(h.sandbox.spawns).toHaveLength(1)
  })

  test('ホストを止めると子プロセスが残らず、次の起動でもそのターンの知らせは 1 つだけ', async () => {
    const h = harness(() => parked())
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* boot(
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('止まったまま'))
            yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
          }),
        )
        expect(h.sandbox.alive()).toBe(0)
        const [stopped] = yield* allTurns.pipe(Effect.provide(db))
        expect(stopped).toMatchObject({ state: 'interrupted', endReason: 'host_stopped' })
        yield* boot(
          Effect.gen(function* () {
            yield* eventually(
              'notice delivered',
              Effect.map(
                allOutbound,
                (rows) => rows.length === 1 && rows.every((r) => r.state === 'delivered'),
              ),
            )
            const [turn] = yield* allTurns
            expect(turn).toMatchObject({ state: 'interrupted', endReason: 'host_stopped' })
            expect((yield* allInbound).map((m) => m.outcome)).toEqual(['interrupted'])
          }),
        )
        yield* boot(Effect.sleep('200 millis'))
      }),
    )
    expect(h.delivered.map((m) => m.kind)).toEqual(['notice'])
    expect(h.sandbox.spawns).toHaveLength(1)
  })
})
