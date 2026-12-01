import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Fiber } from 'effect'
import { z } from 'zod'

import { createMaintenanceTurn } from './maintenance-store.ts'
import { Runtime } from './runtime.ts'
import { digests } from './schema.ts'
import { AgentRuntimeDb, ensureParent, insertSession, setAccess } from './store.ts'
import type { Script } from './testing/fake-cli.ts'
import {
  type Harness,
  allInbound,
  allOutbound,
  allSessions,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  onSharedDb,
  parked,
  pathsOf,
  resetConversation,
  run,
  say,
  stopAgent,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const allDigests = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(digests)
})

const digestCount = (count: number) => Effect.map(allDigests, (rows) => rows.length === count)

const recordsDigest = (headline: string): Script => ({
  first: {
    steps: [
      {
        kind: 'tool',
        name: 'mcp__kurumi__record_digest',
        input: { headline, topics: ['話題 A'], decisions: ['決定 B'], open: [] },
      },
      { kind: 'say', text: '整理しました（チャットには出ない）' },
    ],
  },
})

/** 利用者のターンは `answer`、整理のターンは `maintenance` で答える。整理のターンは spawn の 2 つ目以降 */
const scripted =
  (maintenance: (n: number) => Script, answer = (n: number) => say(`答え${n}`)) =>
  (n: number): Script =>
    n % 2 === 0 ? answer(n) : maintenance(n)

const UserLine = z.object({ type: z.literal('user'), message: z.object({ content: z.string() }) })

const firstPrompt = (h: Harness, n: number) =>
  h.sandbox.received(n).flatMap((line) => {
    const parsed = UserLine.safeParse(line)
    return parsed.success ? [parsed.data.message.content] : []
  })[0] ?? ''

const maintenanceTurns = Effect.map(allTurns, (rows) => rows.filter((t) => t.maintenance !== null))

const minutes = (n: number) => n * 60_000

describe('Digest と整理のターン', () => {
  test('やり直しの前に、会話の Session を fork した整理のターンが Digest を版つきで残し、チャットに何も出さず、fork を捨てる', async () => {
    const h = harness(scripted((n) => recordsDigest(`見出し${n}`)))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('一つ目の話題'))
        yield* eventually('first completed', turnsEnded(1))
        yield* resetConversation()
        const [digest] = yield* allDigests
        expect(digest).toMatchObject({ version: 1, headline: '見出し1', afterReset: 0 })
        expect(digest?.body).toContain('- 話題 A')
        expect(digest?.body).toContain('- 決定 B')
        const [turn] = yield* maintenanceTurns
        expect(turn).toMatchObject({ state: 'completed', maintenance: 'reset' })
        const [original, fork] = yield* allSessions
        expect(fork?.status).toBe('ended')
        expect(existsSync(pathsOf(h, fork!).configDir)).toBe(false)
        expect(existsSync(pathsOf(h, original!).configDir)).toBe(true)
        // 受信は無く、送ったのは最初の答えだけ。
        expect((yield* allOutbound).map((o) => [o.kind, o.body])).toEqual([['final', '答え0']])
        expect((yield* allInbound).map((m) => m.outcome)).toEqual(['answered'])
      }),
    )
    expect(h.sandbox.spawns[1]?.resume).toBe(true)
    expect(h.sandbox.spawns[1]?.args).toContain('--fork-session')
    expect(firstPrompt(h, 1)).toContain('record_digest')
    expect(h.delivered.map((m) => m.body)).toEqual(['答え0'])
  })

  test('Digest の版は会話ごとに増え、やり直しの後のものか前のものかを持つ。次の Session は Digest を入れずに始まる', async () => {
    const h = harness(scripted((n) => recordsDigest(`見出し${n}`)))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('やり直す前の話'))
        yield* eventually('first completed', turnsEnded(1))
        yield* resetConversation()
        yield* runtime.receive(inbound('やり直した後の話'))
        yield* eventually('second completed', turnsEnded(2))
        yield* resetConversation()
        expect((yield* allDigests).map((d) => [d.version, d.afterReset, d.headline])).toEqual([
          [1, 0, '見出し1'],
          [2, 1, '見出し3'],
        ])
      }),
    )
    expect(firstPrompt(h, 2)).not.toContain('見出し1')
    // 2 つ目の整理は、前回の Digest を添えて頼まれない（やり直しの前のものだから）。
    expect(firstPrompt(h, 3)).not.toContain('見出し1')
  })

  test('最後の発言から 30 分後に Digest を作り、同じ状態では作り直さず、新しい発言の後でまた作る', async () => {
    let skew = 0
    const h = harness(
      scripted((n) => recordsDigest(`見出し${n}`)),
      { maintenance: { interval: '20 millis', now: () => Date.now() + skew } },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        skew = minutes(29)
        yield* Effect.sleep('200 millis')
        expect(yield* allDigests).toHaveLength(0)
        skew = minutes(31)
        yield* eventually('digest', digestCount(1))
        yield* eventually(
          'maintenance done',
          Effect.map(maintenanceTurns, (r) => r.length === 1 && r[0]?.state === 'completed'),
        )
        expect((yield* maintenanceTurns)[0]).toMatchObject({
          state: 'completed',
          maintenance: 'idle',
        })
        skew = minutes(120)
        yield* Effect.sleep('300 millis')
        expect(yield* allDigests).toHaveLength(1)

        yield* runtime.receive(inbound('話を続ける'))
        yield* eventually('second completed', turnsEnded(2))
        skew = minutes(200)
        yield* eventually('second digest', digestCount(2))
        expect((yield* allDigests).map((d) => [d.version, d.afterReset])).toEqual([
          [1, 0],
          [2, 0],
        ])
        // 利用者に見えるのは、2 回の答えだけ。
        expect((yield* allOutbound).map((o) => o.kind)).toEqual(['final', 'final'])
      }),
    )
    expect(h.delivered.map((m) => m.body)).toEqual(['答え0', '答え2'])
    // 2 回目の整理には、前回の Digest が添えられる。
    expect(firstPrompt(h, 3)).toContain('見出し1')
  })

  test('ホストが止まっていた間に 30 分が過ぎた分も、起動したときの同じ判定で拾う', async () => {
    let skew = 0
    const h = harness(
      scripted((n) => recordsDigest(`見出し${n}`)),
      { maintenance: { now: () => Date.now() + skew } },
    )
    await onSharedDb(h, (boot) =>
      Effect.gen(function* () {
        yield* boot(
          Effect.gen(function* () {
            const runtime = yield* Runtime
            yield* runtime.receive(inbound('止まる前の話'))
            yield* eventually('first completed', turnsEnded(1))
          }),
        )
        skew = minutes(31)
        yield* boot(
          Effect.gen(function* () {
            yield* eventually('digest', digestCount(1))
            expect((yield* maintenanceTurns)[0]?.maintenance).toBe('idle')
          }),
        )
      }),
    )
    expect(h.delivered.map((m) => m.kind)).toEqual(['final'])
  })

  test('圧縮の後、走っているターンが終わってから Digest を作る', async () => {
    const h = harness(
      scripted(
        (n) => recordsDigest(`見出し${n}`),
        () => ({ first: { steps: [{ kind: 'compact' }, { kind: 'say', text: '圧縮しました' }] } }),
      ),
      { maintenance: { interval: '20 millis' } },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('長い話'))
        yield* eventually('digest', digestCount(1))
        expect((yield* maintenanceTurns)[0]?.maintenance).toBe('compaction')
        expect((yield* allTurns)[0]?.state).toBe('completed')
      }),
    )
  })

  test('整理のターンの中で圧縮が起きても、次の整理を起こさない', async () => {
    let skew = 0
    const compactsThenRecords: Script = {
      first: {
        steps: [
          {
            kind: 'tool',
            name: 'mcp__kurumi__record_digest',
            input: { headline: '見出し', topics: [], decisions: [], open: [] },
          },
          { kind: 'compact' },
        ],
      },
    }
    const h = harness(
      scripted(() => compactsThenRecords),
      { maintenance: { interval: '20 millis', now: () => Date.now() + skew } },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        skew = minutes(31)
        yield* eventually(
          'maintenance done',
          Effect.map(maintenanceTurns, (r) => r[0]?.state === 'completed'),
        )
        yield* Effect.sleep('300 millis')
        expect(yield* maintenanceTurns).toHaveLength(1)
      }),
    )
  })

  test('やり直しの Digest を作る間に届いた受信は、やり直しの後の世代になり、新しい Session の組み直しに入る', async () => {
    const h = harness((n) => (n === 1 ? parked() : say(`答え${n}`)))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('やり直す前の話'))
        yield* eventually('first completed', turnsEnded(1))
        const resetting = yield* Effect.forkChild(resetConversation())
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
        yield* runtime.receive(inbound('やり直しの間の話'))
        h.sandbox.gate(1).release('hold')
        yield* Fiber.join(resetting)
        yield* eventually('held inbound answered', turnsEnded(2))
        expect((yield* allInbound).map((m) => [m.body, m.afterReset])).toEqual([
          ['やり直す前の話', 0],
          ['やり直しの間の話', 1],
        ])
        const active = (yield* allSessions).find((s) => s.status === 'active')!
        const dir = join(pathsOf(h, active).configDir, 'projects')
        for (const f of readdirSync(dir, { recursive: true }))
          if (String(f).endsWith(`${active.claudeSessionId}.jsonl`))
            writeFileSync(join(dir, String(f)), '')
        yield* runtime.receive(inbound('続き'))
        yield* eventually('rebuilt', turnsEnded(3))
      }),
    )
    const prompt = firstPrompt(h, 3)
    expect(prompt).toContain('やり直しの間の話')
    expect(prompt).toContain('答え2')
    expect(prompt).not.toContain('やり直す前の話')
  })

  test('組み直しには、分岐点までの最新の Digest と、直近の発言が入る', async () => {
    let skew = 0
    const h = harness(
      scripted((n) => recordsDigest(`見出し${n}`)),
      { maintenance: { interval: '20 millis', now: () => Date.now() + skew } },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('組み直す前の話'))
        yield* eventually('first completed', turnsEnded(1))
        skew = minutes(31)
        yield* eventually('digest', digestCount(1))
        yield* eventually(
          'maintenance done',
          Effect.map(maintenanceTurns, (r) => r.length === 1 && r[0]?.state === 'completed'),
        )
        const active = (yield* allSessions).find((s) => s.status === 'active')!
        const dir = join(pathsOf(h, active).configDir, 'projects')
        for (const f of readdirSync(dir, { recursive: true }))
          if (String(f).endsWith(`${active.claudeSessionId}.jsonl`))
            writeFileSync(join(dir, String(f)), '')
        yield* runtime.receive(inbound('続き'))
        yield* eventually('rebuilt', turnsEnded(2))
      }),
    )
    const prompt = firstPrompt(h, 2)
    expect(prompt).toContain('見出し1')
    expect(prompt).toContain('- 決定 B')
    expect(prompt).toContain('組み直す前の話')
    expect(prompt).toContain('allowed')
  })

  test('fork できなければ、会話記録の無い新しい Session が History を読んで作り、それも利用者に知らせない', async () => {
    const h = harness((n) =>
      n === 0
        ? say('答え0')
        : n === 1
          ? { rejectFork: true, first: { steps: [] } }
          : recordsDigest(`見出し${n}`),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('分岐できない話'))
        yield* eventually('first completed', turnsEnded(1))
        yield* resetConversation()
        expect(yield* allDigests).toHaveLength(1)
        expect((yield* allOutbound).map((o) => o.kind)).toEqual(['final'])
        expect((yield* maintenanceTurns).map((t) => t.endReason)).toEqual([
          'resume_unreadable',
          null,
        ])
      }),
    )
    expect(h.sandbox.spawns[2]?.resume).toBe(false)
    expect(firstPrompt(h, 2)).toContain('分岐できない話')
    expect(h.delivered.map((m) => m.kind)).toEqual(['final'])
  })

  test('利用許可を外した会話では、整理のターンを起こさない', async () => {
    let skew = 0
    const h = harness(
      scripted((n) => recordsDigest(`見出し${n}`)),
      { maintenance: { interval: '20 millis', now: () => Date.now() + skew } },
    )
    const key = { channel: 'chat', agent: 'test-agent', room: 'C1' }
    await run(
      h,
      Effect.gen(function* () {
        yield* setAccess(key, 'everyone')
        const runtime = yield* Runtime
        yield* runtime.receive(
          inbound('チャンネルの話', {
            room: 'C1',
            conversationKind: 'channel',
            conversationName: 'general',
            mentioned: true,
          }),
        )
        yield* eventually('first completed', turnsEnded(1))
        yield* setAccess(key, undefined)
        skew = minutes(31)
        yield* Effect.sleep('300 millis')
        expect(yield* maintenanceTurns).toEqual([])
      }),
    )
  })

  test('整理のターンの途中でホストが落ちたら、残った fork の置き場所を復旧で消し、中のリンクの先には触れない', async () => {
    const h = harness(() => say('答え'))
    const outside = join(mkdtempSync(join(tmpdir(), 'kurumi-outside-')), 'keep.txt')
    writeFileSync(outside, '残す')
    const fork = { id: crypto.randomUUID() }
    const { configDir } = pathsOf(h, fork)
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const conversation = yield* ensureParent({
            channel: 'chat',
            agent: 'test-agent',
            room: 'c1',
            kind: 'dm',
            name: '利用者',
          })
          yield* insertSession({ ...fork, conversationId: conversation.id, status: 'ended' })
          yield* createMaintenanceTurn(fork.id, 'idle')
        }).pipe(Effect.provide(db))
        mkdirSync(join(configDir, 'projects'), { recursive: true })
        writeFileSync(join(configDir, 'projects', 'a.jsonl'), '{}')
        symlinkSync(outside, join(configDir, 'link'))
        yield* boot(Effect.void)
        expect((yield* allTurns.pipe(Effect.provide(db))).map((t) => t.endReason)).toEqual([
          'host_stopped',
        ])
      }),
    )
    expect(existsSync(join(configDir, '..'))).toBe(false)
    expect(existsSync(outside)).toBe(true)
  })

  test('Agent の停止は、整理のターンもチャットに何も出さずに止める', async () => {
    let skew = 0
    const h = harness(
      scripted(() => parked('hold')),
      { maintenance: { interval: '20 millis', now: () => Date.now() + skew } },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        skew = minutes(31)
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
        yield* stopAgent('test-agent')
        yield* eventually(
          'maintenance stopped',
          Effect.map(maintenanceTurns, (r) => r[0]?.state === 'interrupted'),
        )
        expect((yield* maintenanceTurns)[0]?.endReason).toBe('stopped')
        yield* Effect.sleep('200 millis')
        expect((yield* allOutbound).map((o) => o.kind)).toEqual(['final'])
        expect(yield* allDigests).toHaveLength(0)
      }),
    )
    expect(h.delivered.map((m) => m.kind)).toEqual(['final'])
  })

  test('整理のターンは利用者のターンと同じ枠を使い、利用者のターンが待つ間は始まらない', async () => {
    let skew = 0
    const h = harness(
      (n) =>
        n === 0
          ? say('答え')
          : n === 1
            ? parked('hold')
            : n === 2
              ? say('三つ目の答え')
              : recordsDigest('整理'),
      {
        maxConcurrentTurns: 1,
        maintenance: { interval: '20 millis', now: () => Date.now() + skew },
      },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('一つ目', { room: 'r1' }))
        yield* eventually('first completed', turnsEnded(1))
        // r2 の利用者のターンが枠を握る間に、r1 の整理の時間になる。
        yield* runtime.receive(inbound('二つ目', { room: 'r2' }))
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
        skew = minutes(31)
        yield* Effect.sleep('300 millis')
        expect(h.sandbox.spawns).toHaveLength(2)
        // 枠が空く前に、r3 の利用者のターンが待つ。
        yield* runtime.receive(inbound('三つ目', { room: 'r3' }))
        yield* Effect.sleep('100 millis')
        h.sandbox.gate(1).release('hold')
        yield* eventually(
          'third started',
          Effect.sync(() => firstPrompt(h, 2).includes('三つ目')),
        )
        yield* eventually(
          'digest',
          Effect.map(allDigests, (rows) => rows.length >= 1),
        )
      }),
    )
  })
})
