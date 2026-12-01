import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { Effect } from 'effect'

import {
  backupMemory,
  listBackups,
  liveMemory,
  memoryDir,
  removeWithoutLinks,
  restoreMemory,
} from './memory.ts'
import { Runtime } from './runtime.ts'
import { memoryConsolidations } from './schema.ts'
import { AgentRuntimeDb } from './store.ts'
import type { Script, Step } from './testing/fake-cli.ts'
import {
  allToolCalls,
  allTurns,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  run,
  say,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const consolidations = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(memoryConsolidations)
})

const write = (file: string, content: string): Step => ({
  kind: 'tool',
  name: 'Write',
  input: { file_path: `/work/memory/${file}` },
  writes: { path: `memory/${file}`, content },
})

const digest: Script = {
  first: {
    steps: [
      {
        kind: 'tool',
        name: 'mcp__kurumi__record_digest',
        input: { headline: '見出し', topics: [], decisions: [], open: [] },
      },
    ],
  },
}

const tool = (name: string, input: Record<string, string>): Step => ({
  kind: 'tool',
  name,
  input,
})

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  )

const read = (dir: string, path: string) => readFileSync(join(memoryDir(dir), path), 'utf8')

describe('Memory の統合', () => {
  test('統合の間に通常のターンが書いた記憶が残り、統合だけが変えた分は入り、重なった分は通常のターンの側が残る', async () => {
    let clock = 0
    const nightHour = new Date(Date.now() - 3_600_000).getHours()
    const consolidation: Script = {
      first: {
        steps: [
          { kind: 'park', name: 'hold' },
          write('a.md', 'one\n2\n3\n'),
          write('b.md', 'y\n'),
          write('consolidated.md', '統合で足した\n'),
          { kind: 'say', text: '整えました' },
        ],
      },
    }
    const duringTurn: Script = {
      first: {
        steps: [
          write('a.md', '1\n2\nthree\n'),
          write('b.md', 'z\n'),
          write('day.md', '日中に覚えた\n'),
          { kind: 'say', text: '覚えました' },
        ],
      },
    }
    const h = harness(
      (n) =>
        [say('答え'), digest, consolidation, duringTurn][n] ?? (n % 2 === 0 ? say('答え') : digest),
      { maintenance: { interval: '20 millis', now: () => Date.now() + clock, nightHour } },
    )
    const memory = memoryDir(h.agentDir)
    mkdirSync(memory, { recursive: true })
    writeFileSync(join(memory, 'a.md'), '1\n2\n3\n')
    writeFileSync(join(memory, 'b.md'), 'x\n')
    writeFileSync(join(memory, 'keep.md'), '変えない\n')
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        clock = 31 * 60_000
        yield* Effect.promise(() => h.sandbox.gate(2).reached('hold'))
        // 統合の最中に、通常のターンが記憶を書く。
        yield* runtime.receive(inbound('もう一つ'))
        yield* eventually('second completed', turnsEnded(2))
        h.sandbox.gate(2).release('hold')
        yield* eventually(
          'consolidated',
          Effect.map(consolidations, (r) => r.length === 1),
        )
        const [row] = yield* consolidations
        expect(row).toMatchObject({ agent: 'test-agent', outcome: 'conflicted' })
        expect(JSON.parse(row!.conflicts)).toEqual(['b.md'])
        yield* Effect.sleep('300 millis')
        // 同じ夜には、もう整理しない。
        expect(yield* consolidations).toHaveLength(1)
      }),
    )
    expect(read(h.agentDir, 'a.md')).toBe('one\n2\nthree\n')
    expect(read(h.agentDir, 'b.md')).toBe('z\n')
    expect(read(h.agentDir, 'day.md')).toBe('日中に覚えた\n')
    expect(read(h.agentDir, 'consolidated.md')).toBe('統合で足した\n')
    expect(read(h.agentDir, 'keep.md')).toBe('変えない\n')
    // 統合の前の Memory が控えにある。
    const [backup] = await listBackups(h.agentDir)
    expect(readFileSync(join(h.agentDir, 'memory-backups', backup!, 'a.md'), 'utf8')).toBe(
      '1\n2\n3\n',
    )
    // 整理のターンは、控えの写しの /work/memory で動き、チャットには何も出さない。
    expect(h.sandbox.spawns[2]!.turn.workspaceDir).not.toBe(join(h.agentDir, 'work'))
    expect(h.delivered.map((m) => m.body)).toEqual(['答え', '覚えました'])
  })

  test('統合のターンは、/work/memory の外へ出るパス、パスの無い入力、外を指す glob、知らない欄を持つ入力を使えない', async () => {
    let clock = 0
    const nightHour = new Date(Date.now() - 3_600_000).getHours()
    const consolidation: Script = {
      first: {
        steps: [
          tool('Read', { file_path: '/work/memory/MEMORY.md' }),
          tool('Read', { file_path: '/work/memory/../secret' }),
          tool('Read', {}),
          tool('Glob', { pattern: '*.md' }),
          tool('Glob', { pattern: '../**', path: '/work/memory' }),
          tool('Glob', { pattern: '/work/**', path: '/work/memory' }),
          tool('Grep', { pattern: 'x', path: '/work/memory/./../' }),
          tool('Glob', { pattern: '*.md', path: '/etc', file_path: '/work/memory/a.md' }),
          tool('Grep', { pattern: 'x', file_path: '/work/memory/a.md', path: '/etc' }),
          tool('Read', { file_path: '/work/memory/a.md', path: '/etc' }),
          tool('Glob', { pattern: '*.md', path: '/work/memory' }),
          { kind: 'say', text: '整えました' },
        ],
      },
    }
    const h = harness((n) => [say('答え'), digest, consolidation][n] ?? say('答え'), {
      maintenance: { interval: '20 millis', now: () => Date.now() + clock, nightHour },
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        clock = 31 * 60_000
        yield* eventually(
          'consolidated',
          Effect.map(consolidations, (r) => r.length === 1),
        )
        const turn = (yield* allTurns).find((t) => t.maintenance === 'memory')!
        const allowed = (yield* allToolCalls).filter((c) => c.turnId === turn.id)
        expect(allowed.map((c) => c.inputSummary)).toEqual([
          JSON.stringify({ file_path: '/work/memory/MEMORY.md' }),
          JSON.stringify({ pattern: '*.md', path: '/work/memory' }),
        ])
      }),
    )
  })

  test('Digest が無い間は整理しない', async () => {
    const h = harness(() => say('答え'), { maintenance: { interval: '20 millis', nightHour: 0 } })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        yield* Effect.sleep('200 millis')
        expect(yield* consolidations).toHaveLength(0)
      }),
    )
  })
})

describe('控えと戻し', () => {
  test('控えから戻すと、戻す前の Memory も控えに残り、リンクはたどらない', async () => {
    const h = harness(() => say('x'))
    const memory = memoryDir(h.agentDir)
    mkdirSync(memory, { recursive: true })
    writeFileSync(join(memory, 'a.md'), '古い\n')
    const outside = join(h.agentDir, 'outside.txt')
    writeFileSync(outside, '外\n')
    symlinkSync(outside, join(memory, 'link.md'))
    const name = await backupMemory(h.agentDir, 1_000)
    // リンクは控えに入らない。
    expect(readdirSync(join(h.agentDir, 'memory-backups', name))).toEqual(['a.md'])
    writeFileSync(join(memory, 'a.md'), '新しい\n')
    writeFileSync(join(memory, 'extra.md'), '増えた\n')
    const before = await restoreMemory(h.agentDir, name, 2_000)
    expect(readFileSync(join(memory, 'a.md'), 'utf8')).toBe('古い\n')
    expect(existsSync(join(memory, 'extra.md'))).toBe(false)
    expect(readFileSync(join(h.agentDir, 'memory-backups', before, 'a.md'), 'utf8')).toBe(
      '新しい\n',
    )
    expect(readFileSync(outside, 'utf8')).toBe('外\n')
  })

  test('控えは 14 回分だけ残す', async () => {
    const h = harness(() => say('x'))
    mkdirSync(memoryDir(h.agentDir), { recursive: true })
    for (let i = 0; i < 16; i++) await backupMemory(h.agentDir, 1_000 + i)
    expect(await listBackups(h.agentDir)).toHaveLength(14)
  })

  test('消すときも、途中のディレクトリや memory 自体がリンクなら、リンクの先には触れない', async () => {
    const h = harness(() => say('x'))
    const memory = memoryDir(h.agentDir)
    const outside = join(h.agentDir, 'outside')
    mkdirSync(memory, { recursive: true })
    mkdirSync(outside)
    writeFileSync(join(outside, 'x.md'), '外\n')
    symlinkSync(outside, join(memory, 'sub'))
    const place = liveMemory(h.agentDir)
    expect(await failure(removeWithoutLinks(place, 'sub/x.md'))).toBeInstanceOf(Error)
    // 最後の名前がリンクなら、リンクだけが消える。
    symlinkSync(join(outside, 'x.md'), join(memory, 'l.md'))
    await removeWithoutLinks(place, 'l.md')
    expect(existsSync(join(memory, 'l.md'))).toBe(false)
    expect(readFileSync(join(outside, 'x.md'), 'utf8')).toBe('外\n')
    // memory 自体を差し替えられても、控えの戻しは先に書かない。
    const name = await backupMemory(h.agentDir, 1_000)
    mkdirSync(join(h.agentDir, 'memory-backups', name, 'd'), { recursive: true })
    writeFileSync(join(h.agentDir, 'memory-backups', name, 'd', 'n.md'), '新\n')
    rmSync(memory, { recursive: true })
    symlinkSync(outside, memory)
    expect(await failure(restoreMemory(h.agentDir, name, 2_000))).toBeInstanceOf(Error)
    expect(readdirSync(outside)).toEqual(['x.md'])
  })
})
