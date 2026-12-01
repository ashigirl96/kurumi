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

import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { z } from 'zod'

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
import { type Access, AgentRuntimeDb, setAccess, setStyle } from './store.ts'
import type { Script, Step } from './testing/fake-cli.ts'
import {
  allToolCalls,
  allTurns,
  disposeSandboxes,
  eventually,
  type Harness,
  harness,
  inbound,
  resetConversation,
  run,
  say,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const consolidations = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db
    .select()
    .from(memoryConsolidations)
    .where(eq(memoryConsolidations.agent, 'test-agent'))
})

const write = (file: string, content: string): Step => ({
  kind: 'tool',
  name: 'Write',
  input: { file_path: `/work/memory/${file}` },
  writes: { path: `memory/${file}`, content },
})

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

/** 夜の始まりを次の時に置き、前回の統合を今にした記録を残す。`nextNight` で時計を 1 日進めると、統合が 1 回走る */
const nights = () => {
  let clock = 0
  return {
    maintenance: {
      interval: '20 millis' as const,
      idle: '1000 days' as const,
      now: () => Date.now() + clock,
      nightHour: new Date(Date.now() + 3_600_000).getHours(),
    },
    seed: Effect.gen(function* () {
      const db = yield* AgentRuntimeDb
      const at = new Date()
      yield* db.insert(memoryConsolidations).values({
        agent: 'test-agent',
        backup: 'seed',
        outcome: 'merged',
        conflicts: '[]',
        startedAt: at,
        endedAt: at,
      })
    }),
    nextNight: () => {
      clock += 86_400_000
    },
  }
}

const UserLine = z.object({ type: z.literal('user'), message: z.object({ content: z.string() }) })
const Source = z.object({
  conversation: z.string(),
  messages: z.array(
    z.object({ from: z.enum(['user', 'agent']), text: z.string(), at: z.string() }),
  ),
})

/** `test-agent` の統合のターンごとに、受け取った発言を、会話ごとに [誰が, 本文] の並びで返す */
const consolidationInputs = (h: Harness) =>
  h.sandbox.spawns.flatMap((spawn, n) => {
    if (spawn.turn.workspaceDir !== join(h.agentDir, 'memory-merge', 'work')) return []
    const content = h.sandbox.received(n).flatMap((line) => {
      const parsed = UserLine.safeParse(line)
      return parsed.success ? [parsed.data.message.content] : []
    })[0]!
    return [
      z
        .array(Source)
        .parse(JSON.parse(content.split('\n')[1]!))
        .map((s) => [s.conversation, s.messages.map((m) => [m.from, m.text])]),
    ]
  })

const channel = { room: 'C1', conversationKind: 'channel', conversationName: 'general' } as const
const colleague = { sender: 'U2', senderName: 'Alice', fromUser: false }
const openChannel = (access: Access) =>
  Effect.gen(function* () {
    yield* setAccess({ channel: 'chat', agent: 'test-agent', room: 'C1' }, access)
    yield* setStyle({ channel: 'chat', agent: 'test-agent', room: 'C1' }, 'timeline')
  })

const consolidated = (count: number) =>
  Effect.map(consolidations, (rows) => rows.length === count + 1)

const read = (dir: string, path: string) => readFileSync(join(memoryDir(dir), path), 'utf8')

describe('Memory の統合', () => {
  test('前回より後の、許可のある人の受信とエージェントの返事が、会話ごとに古い順に渡り、許可の無い人の受信は渡らない', async () => {
    const night = nights()
    const h = harness((n) => (n < 3 ? say(`答え${n}`) : say('整えました')), {
      maintenance: night.maintenance,
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* night.seed
        yield* openChannel('user')
        yield* runtime.receive(inbound('DM で一つ目'))
        yield* eventually('dm', turnsEnded(1))
        yield* runtime.receive(inbound('同僚の案', { ...channel, ...colleague }))
        yield* runtime.receive(inbound('チャンネルで聞く', channel))
        yield* eventually('channel', turnsEnded(2))
        yield* runtime.receive(inbound('DM で二つ目'))
        yield* eventually('dm again', turnsEnded(3))
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 3),
        )
        night.nextNight()
        yield* eventually('consolidated', consolidated(1))
      }),
    )
    expect(consolidationInputs(h)).toEqual([
      [
        [
          '利用者',
          [
            ['user', 'DM で一つ目'],
            ['agent', '答え0'],
            ['user', 'DM で二つ目'],
            ['agent', '答え2'],
          ],
        ],
        [
          'general',
          [
            ['user', 'チャンネルで聞く'],
            ['agent', '答え1'],
          ],
        ],
      ],
    ])
  })

  test('別の Agent の会話と、利用許可を外した会話は、統合に渡らない', async () => {
    const night = nights()
    const h = harness(() => say('答え'), { maintenance: night.maintenance })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* night.seed
        yield* openChannel('user')
        yield* runtime.receive(inbound('DM で話す'))
        yield* runtime.receive(inbound('別の Agent に話す', { agent: 'a' }))
        yield* runtime.receive(inbound('チャンネルで話す', channel))
        yield* eventually('answered', turnsEnded(3))
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 3),
        )
        yield* setAccess({ channel: 'chat', agent: 'test-agent', room: 'C1' }, undefined)
        night.nextNight()
        yield* eventually('consolidated', consolidated(1))
      }),
    )
    expect(consolidationInputs(h)).toEqual([
      [
        [
          '利用者',
          [
            ['user', 'DM で話す'],
            ['agent', '答え'],
          ],
        ],
      ],
    ])
  })

  test('上限を超えた分は渡さず、次の統合が続きから漏れなく読む', async () => {
    const night = nights()
    const h = harness((n) => say(`答え${n}`), {
      maintenance: { ...night.maintenance, consolidationLimit: 3 },
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* night.seed
        for (const [i, body] of ['一つ目', '二つ目', '三つ目'].entries()) {
          yield* runtime.receive(inbound(body))
          yield* eventually(body, turnsEnded(i + 1))
        }
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 3),
        )
        night.nextNight()
        yield* eventually('first night', consolidated(1))
        night.nextNight()
        yield* eventually('second night', consolidated(2))
      }),
    )
    expect(consolidationInputs(h)).toEqual([
      [
        [
          '利用者',
          [
            ['user', '一つ目'],
            ['agent', '答え0'],
            ['user', '二つ目'],
          ],
        ],
      ],
      [
        [
          '利用者',
          [
            ['agent', '答え1'],
            ['user', '三つ目'],
            ['agent', '答え2'],
          ],
        ],
      ],
    ])
  })

  test('統合が失敗したときは、次の統合が同じ範囲をもう一度読む', async () => {
    const night = nights()
    const crash: Script = { first: { steps: [{ kind: 'crash', code: 1 }] } }
    const h = harness((n) => [say('答え'), crash][n] ?? say('整えました'), {
      maintenance: night.maintenance,
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* night.seed
        yield* runtime.receive(inbound('覚えておいて'))
        yield* eventually('answered', turnsEnded(1))
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 1),
        )
        night.nextNight()
        yield* eventually('failed night', consolidated(1))
        expect((yield* consolidations).at(-1)!.outcome).toBe('failed')
        night.nextNight()
        yield* eventually('next night', consolidated(2))
      }),
    )
    const once = [
      [
        '利用者',
        [
          ['user', '覚えておいて'],
          ['agent', '答え'],
        ],
      ],
    ]
    expect(consolidationInputs(h)).toEqual([once, once])
  })

  test('Reset より前でも、前回の統合より後の発言は渡る', async () => {
    const night = nights()
    const h = harness(() => say('答え'), { maintenance: night.maintenance })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* night.seed
        yield* runtime.receive(inbound('やり直す前'))
        yield* eventually('before reset', turnsEnded(1))
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 1),
        )
        yield* resetConversation()
        yield* runtime.receive(inbound('やり直した後'))
        yield* eventually('after reset', turnsEnded(2))
        yield* eventually(
          'delivered again',
          Effect.sync(() => h.delivered.filter((m) => m.body === '答え').length === 2),
        )
        night.nextNight()
        yield* eventually('consolidated', consolidated(1))
      }),
    )
    expect(consolidationInputs(h)).toEqual([
      [
        [
          '利用者',
          [
            ['user', 'やり直す前'],
            ['agent', '答え'],
            ['user', 'やり直した後'],
            ['agent', '答え'],
          ],
        ],
      ],
    ])
  })

  test('統合の間に通常のターンが書いた記憶が残り、統合だけが変えた分は入り、重なった分は通常のターンの側が残る', async () => {
    const night = nights()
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
    const h = harness((n) => [say('答え'), consolidation, duringTurn][n] ?? say('答え'), {
      maintenance: night.maintenance,
    })
    const memory = memoryDir(h.agentDir)
    mkdirSync(memory, { recursive: true })
    writeFileSync(join(memory, 'a.md'), '1\n2\n3\n')
    writeFileSync(join(memory, 'b.md'), 'x\n')
    writeFileSync(join(memory, 'keep.md'), '変えない\n')
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* night.seed
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        night.nextNight()
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
        // 統合の最中に、通常のターンが記憶を書く。
        yield* runtime.receive(inbound('もう一つ'))
        yield* eventually('second completed', turnsEnded(2))
        h.sandbox.gate(1).release('hold')
        yield* eventually('consolidated', consolidated(1))
        const [, row] = yield* consolidations
        expect(row).toMatchObject({ agent: 'test-agent', outcome: 'conflicted' })
        expect(JSON.parse(row!.conflicts)).toEqual(['b.md'])
        yield* Effect.sleep('300 millis')
        // 同じ夜には、もう整理しない。
        expect(yield* consolidations).toHaveLength(2)
        // 重なった統合は読み始めを進めないので、次の夜は同じ範囲の頭から読む。
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 2),
        )
        night.nextNight()
        yield* eventually('next night', consolidated(2))
      }),
    )
    expect(consolidationInputs(h)[1]).toEqual([
      [
        '利用者',
        [
          ['user', '話し始める'],
          ['agent', '答え'],
          ['user', 'もう一つ'],
          ['agent', '覚えました'],
        ],
      ],
    ])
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
    expect(h.sandbox.spawns[1]!.turn.workspaceDir).not.toBe(join(h.agentDir, 'work'))
    expect(h.delivered.map((m) => m.body)).toEqual(['答え', '覚えました'])
  })

  test('統合のターンは、/work/memory の外へ出るパス、パスの無い入力、外を指す glob、知らない欄を持つ入力を使えない', async () => {
    const night = nights()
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
    const h = harness((n) => [say('答え'), consolidation][n] ?? say('答え'), {
      maintenance: night.maintenance,
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* night.seed
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        night.nextNight()
        yield* eventually('consolidated', consolidated(1))
        const turn = (yield* allTurns).find((t) => t.maintenance === 'memory')!
        const allowed = (yield* allToolCalls).filter((c) => c.turnId === turn.id)
        expect(allowed.map((c) => c.inputSummary)).toEqual([
          JSON.stringify({ file_path: '/work/memory/MEMORY.md' }),
          JSON.stringify({ pattern: '*.md', path: '/work/memory' }),
        ])
      }),
    )
  })

  test('前回の統合より後に発言が無い夜は、統合しない', async () => {
    const night = nights()
    const h = harness(() => say('答え'), { maintenance: night.maintenance })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* night.seed
        yield* runtime.receive(inbound('話し始める'))
        yield* eventually('first completed', turnsEnded(1))
        yield* eventually(
          'delivered',
          Effect.sync(() => h.delivered.length === 1),
        )
        night.nextNight()
        yield* eventually('consolidated', consolidated(1))
        night.nextNight()
        yield* Effect.sleep('200 millis')
        expect(yield* consolidations).toHaveLength(2)
        expect(h.sandbox.spawns).toHaveLength(2)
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
