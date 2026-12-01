import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect } from 'effect'

import { sessionPaths } from './paths.ts'
import { Runtime } from './runtime.ts'
import type { ForkPoint } from './schema.ts'
import { ensureThread, insertSession } from './store.ts'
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
  resetConversation,
  run,
  say,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const transcriptOf = (h: Harness, sessionId: string, claudeSessionId: string) => {
  const dir = join(sessionPaths(h.agentDir, { id: sessionId }).configDir, 'projects')
  const file = readdirSync(dir, { recursive: true }).find((f) =>
    String(f).endsWith(`${claudeSessionId}.jsonl`),
  )
  return file === undefined ? undefined : join(dir, String(file))
}

const receivedText = (h: Harness, n: number) =>
  h.sandbox
    .received(n)
    .map((line) => JSON.stringify(line))
    .join('')

const flagsOf = (h: Harness, n: number) => h.sandbox.spawns[n]!.args.join(' ')

const turnOf = (n: number, special: Record<number, Script> = {}): Script =>
  special[n] ?? say(`答え${n}`)

const threadTurnDone = Effect.map(
  allTurns,
  (rows) => rows.length >= 3 && rows.at(-1)?.state === 'completed',
)

const withSeededChild = async (
  childFile: (spec: ForkPoint) => string | undefined,
  setup: (configDir: string) => void = () => {},
) => {
  const h = harness((n) => turnOf(n))
  const root = inbound('最初の話題')
  const seeded = await run(
    h,
    Effect.gen(function* () {
      const runtime = yield* Runtime
      yield* runtime.receive(root)
      yield* eventually('first', turnsEnded(1))
      const [parentConversation] = yield* allConversations
      const [parent] = yield* allSessions
      const turn = (yield* allTurns)[0]!
      const spec: ForkPoint = {
        parentSessionId: parent!.id,
        parentClaudeSessionId: parent!.claudeSessionId!,
        atUuid: turn.lastAssistantUuid!,
        until: turn.endedAt!.getTime(),
      }
      const thread = yield* ensureThread(parentConversation!, root.platformMessageId, 'user')
      const child = { id: crypto.randomUUID(), claudeSessionId: crypto.randomUUID() }
      yield* insertSession({ ...child, conversationId: thread.id, status: 'active', fork: spec })
      const { configDir } = sessionPaths(h.agentDir, child)
      const file = join(configDir, 'projects', '-work', `${child.claudeSessionId}.jsonl`)
      mkdirSync(join(configDir, 'projects', '-work'), { recursive: true })
      setup(configDir)
      const content = childFile(spec)
      if (content !== undefined) writeFileSync(file, content)
      yield* runtime.receive(inbound('スレッドで続き', { threadRoot: root.platformMessageId }))
      yield* eventually('thread turn', turnsEnded(2))
      return { child, spec, file }
    }),
  )
  return { h, ...seeded }
}

const rebuiltOnce = async (
  h: Harness,
  breakParent: (parentFile: string, atUuid: string) => void,
) => {
  const root = inbound('最初の話題')
  await run(
    h,
    Effect.gen(function* () {
      const runtime = yield* Runtime
      yield* runtime.receive(root)
      yield* eventually('first', turnsEnded(1))
      // 切る時刻は ms 単位なので、次の発言をそれより後にする。
      yield* Effect.sleep('20 millis')
      yield* runtime.receive(inbound('二つ目の話題'))
      yield* eventually('second', turnsEnded(2))
      const [parent] = yield* allSessions
      breakParent(
        transcriptOf(h, parent!.id, parent!.claudeSessionId!)!,
        (yield* allTurns)[0]!.lastAssistantUuid!,
      )
      yield* runtime.receive(inbound('スレッドで続き', { threadRoot: root.platformMessageId }))
      yield* eventually('answered', threadTurnDone)
      yield* eventually(
        'notice delivered',
        Effect.sync(() => h.delivered.some((m) => m.kind === 'notice')),
      )
    }),
  )
  expect(h.delivered.filter((m) => m.kind === 'notice')).toHaveLength(1)
  expect(h.delivered.find((m) => m.kind === 'notice')?.body).toContain('組み直')
}

describe('DM のスレッドでの返信からの分岐', () => {
  test('根を含むターンが終わっていれば、その終わりで切った親の会話記録から fork して答え、親の会話記録は変わらない', async () => {
    const h = harness((n) => turnOf(n))
    const root = inbound('最初の話題')
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(root)
        yield* eventually('first', turnsEnded(1))
        yield* runtime.receive(inbound('二つ目の話題'))
        yield* eventually('second', turnsEnded(2))
        const [parent] = yield* allSessions
        const parentFile = transcriptOf(h, parent!.id, parent!.claudeSessionId!)!
        const before = readFileSync(parentFile, 'utf8')

        yield* runtime.receive(inbound('スレッドで続き', { threadRoot: root.platformMessageId }))
        yield* eventually('thread turn', turnsEnded(3))

        const at = (yield* allTurns)[0]!.lastAssistantUuid!
        const child = (yield* allSessions).find((s) => s.id !== parent!.id)!
        expect(child.fork).toMatchObject({
          parentSessionId: parent!.id,
          parentClaudeSessionId: parent!.claudeSessionId,
          atUuid: at,
        })
        expect(child.fork?.rootBody).toBeUndefined()
        expect(flagsOf(h, 2)).toContain(`--resume=${parent!.claudeSessionId}`)
        expect(flagsOf(h, 2)).toContain('--fork-session')
        expect(flagsOf(h, 2)).toContain(`--session-id=${child.claudeSessionId}`)
        expect(flagsOf(h, 2)).toContain(`--resume-session-at=${at}`)
        expect(readFileSync(parentFile, 'utf8')).toBe(before)

        const copy = readFileSync(transcriptOf(h, child.id, parent!.claudeSessionId!)!, 'utf8')
        expect(copy).toContain(at)
        expect(copy).not.toContain('二つ目の話題')
        const forked = readFileSync(transcriptOf(h, child.id, child.claudeSessionId!)!, 'utf8')
        expect(forked).toContain(at)
        expect(forked).toContain('スレッドで続き')
        expect(forked).not.toContain('二つ目の話題')
        expect(receivedText(h, 2)).not.toContain('Kurumi からの知らせ')
        expect((yield* allConversations).filter((c) => c.parentId !== null)).toHaveLength(1)
      }),
    )
  })

  test('根を含むターンがまだ動いていれば、それより前に終わったターンから fork し、根の本文を最初の入力に添える', async () => {
    const hold: Script = {
      first: {
        steps: [
          { kind: 'park', name: 'hold' },
          { kind: 'say', text: '動いている' },
        ],
      },
    }
    const h = harness((n) => turnOf(n, { 1: hold }))
    const second = inbound('動いているターンの話題')
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('最初の話題'))
        yield* eventually('first', turnsEnded(1))
        yield* runtime.receive(second)
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))

        yield* runtime.receive(inbound('ここから枝', { threadRoot: second.platformMessageId }))
        yield* eventually(
          'thread turn',
          Effect.map(
            allSessions,
            (rows) => rows.some((s) => s.fork !== null) && h.sandbox.spawns.length === 3,
          ),
        )
        yield* eventually(
          'thread answered',
          Effect.sync(() => h.delivered.length >= 2),
        )
        const child = (yield* allSessions).find((s) => s.fork !== null)!
        expect(child.fork).toMatchObject({
          atUuid: (yield* allTurns)[0]!.lastAssistantUuid!,
          rootBody: '動いているターンの話題',
        })
        expect(flagsOf(h, 2)).toContain('--fork-session')
        expect(receivedText(h, 2)).toContain('動いているターンの話題')
        h.sandbox.gate(1).release('hold')
        yield* eventually('all done', turnsEnded(3))
      }),
    )
  })

  test('根を含むターンが親の最初のターンで、まだ動いていれば、fork せず空の Session で始め、根の本文を最初の入力に添える', async () => {
    const hold: Script = {
      first: {
        steps: [
          { kind: 'park', name: 'hold' },
          { kind: 'say', text: '動いている' },
        ],
      },
    }
    const h = harness((n) => turnOf(n, { 0: hold }))
    const first = inbound('最初のターンの話題')
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(first)
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(inbound('ここから枝', { threadRoot: first.platformMessageId }))
        yield* eventually(
          'thread answered',
          Effect.sync(() => h.delivered.length >= 1),
        )
        const [, child] = yield* allSessions
        expect(child?.fork).toEqual({ rootBody: '最初のターンの話題' })
        expect(flagsOf(h, 1)).not.toContain('--resume')
        expect(receivedText(h, 1)).toContain('最初のターンの話題')
        expect(receivedText(h, 1)).toContain('ここから枝')
        h.sandbox.gate(0).release('hold')
        yield* eventually('all done', turnsEnded(2))
      }),
    )
  })

  test('親の会話がやり直された後でも、分岐点が使えない子は、分岐した時点の親の History で組み直す', async () => {
    const h = harness((n) => turnOf(n))
    const root = inbound('最初の話題')
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(root)
        yield* eventually('first', turnsEnded(1))
        const [parentConversation] = yield* allConversations
        const [parent] = yield* allSessions
        const turn = (yield* allTurns)[0]!
        const thread = yield* ensureThread(parentConversation!, root.platformMessageId, 'user')
        yield* insertSession({
          id: crypto.randomUUID(),
          claudeSessionId: crypto.randomUUID(),
          conversationId: thread.id,
          status: 'active',
          fork: {
            parentSessionId: parent!.id,
            parentClaudeSessionId: parent!.claudeSessionId!,
            atUuid: 'not-in-parent-transcript',
            until: turn.endedAt!.getTime(),
          },
        })
        yield* resetConversation()
        yield* runtime.receive(inbound('スレッドで続き', { threadRoot: root.platformMessageId }))
        yield* eventually('thread turn', turnsEnded(2))
      }),
    )
    const prompt = receivedText(h, 2)
    expect(prompt).toContain('最初の話題')
    expect(prompt).toContain('答え0')
  })

  describe('fork が済んだかは、子の会話記録の中身で決める', () => {
    test('分岐点の uuid の行があれば済みで、子を resume する', async () => {
      const { h, child } = await withSeededChild(
        (spec) => `${JSON.stringify({ uuid: spec.atUuid })}\n`,
      )
      expect(flagsOf(h, 1)).not.toContain('--fork-session')
      expect(flagsOf(h, 1)).toContain(`--resume=${child.claudeSessionId}`)
    })

    test('分岐点の uuid の行が無いファイルがあれば退けてから、同じ id で fork し直す', async () => {
      const { h, child, spec } = await withSeededChild(
        () => `${JSON.stringify({ uuid: 'other' })}\n`,
      )
      const file = transcriptOf(h, child.id, child.claudeSessionId)!
      expect(flagsOf(h, 1)).toContain('--fork-session')
      expect(flagsOf(h, 1)).toContain(`--session-id=${child.claudeSessionId}`)
      expect(readFileSync(file, 'utf8')).not.toContain('other')
      expect(readFileSync(file, 'utf8')).toContain(spec.atUuid)
    })

    test('子の projects がほかの場所へのリンクでも、リンク先には書かず、本物のディレクトリに写して fork する', async () => {
      const elsewhere = mkdtempSync(join(tmpdir(), 'kurumi-fork-link-'))
      const { h, child } = await withSeededChild(
        () => undefined,
        (configDir) => {
          rmSync(join(configDir, 'projects'), { recursive: true })
          symlinkSync(elsewhere, join(configDir, 'projects'))
        },
      )
      expect(readdirSync(elsewhere)).toEqual([])
      expect(flagsOf(h, 1)).toContain('--fork-session')
      expect(transcriptOf(h, child.id, child.claudeSessionId)).toBeDefined()
    })

    test('ファイルが無ければ、同じ id で fork する', async () => {
      const { h, child } = await withSeededChild(() => undefined)
      expect(flagsOf(h, 1)).toContain('--fork-session')
      expect(flagsOf(h, 1)).toContain(`--session-id=${child.claudeSessionId}`)
    })
  })

  describe('分岐点が使えないときは、組み直しに落として 1 回だけ知らせる', () => {
    test('親の会話記録に分岐点が無ければ、fork せず、親の History を分岐点まで入れて答える', async () => {
      const h = harness((n) => turnOf(n))
      await rebuiltOnce(h, (file, at) =>
        writeFileSync(
          file,
          readFileSync(file, 'utf8')
            .split('\n')
            .filter((line) => !line.includes(at))
            .join('\n'),
        ),
      )
      expect(flagsOf(h, 2)).not.toContain('--fork-session')
      expect(flagsOf(h, 2)).not.toContain('--resume')
      const prompt = receivedText(h, 2)
      expect(prompt).toContain('最初の話題')
      expect(prompt).toContain('答え0')
      expect(prompt).not.toContain('二つ目の話題')
      expect(prompt).toContain('allowed')
    })

    test('CLI が分岐点を拒んだら、同じ受信をそのまま組み直して答え、繰り返さない', async () => {
      const h = harness((n) => turnOf(n, { 2: { ...say('x'), rejectFork: true } }))
      await rebuiltOnce(h, () => {})
      expect(h.sandbox.spawns).toHaveLength(4)
      expect(flagsOf(h, 2)).toContain('--fork-session')
      expect(flagsOf(h, 3)).not.toContain('--fork-session')
      expect(receivedText(h, 3)).toContain('スレッドで続き')
    })
  })
})
