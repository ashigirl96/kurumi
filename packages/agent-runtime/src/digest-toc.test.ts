import { afterEach, describe, expect, test } from 'bun:test'

import { Effect } from 'effect'
import { z } from 'zod'

import { Runtime } from './runtime.ts'
import { type ConversationId, digests, turns } from './schema.ts'
import { AgentRuntimeDb, ensureThread, findParent } from './store.ts'
import {
  type Harness,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  run,
  say,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const UserLine = z.object({ type: z.literal('user'), message: z.object({ content: z.string() }) })

const firstPrompt = (h: Harness, n: number) =>
  h.sandbox.received(n).flatMap((line) => {
    const parsed = UserLine.safeParse(line)
    return parsed.success ? [parsed.data.message.content] : []
  })[0] ?? ''

const key = { channel: 'chat', agent: 'test-agent', room: 'c1' }

const seedDigest = (
  conversationId: ConversationId,
  version: number,
  headline: string,
  at: number,
) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [turn] = yield* db
      .insert(turns)
      .values({ sessionId: 'seed', state: 'completed', maintenance: 'idle' })
      .returning({ id: turns.id })
    yield* db.insert(digests).values({
      conversationId,
      version,
      headline,
      body: `## 話題\n- 話題\n\n## 決定事項\n- 決めたこと ${headline}\n\n## 未決の事項\nなし`,
      afterReset: 0,
      turnId: turn!.id,
      createdAt: new Date(at),
    })
  })

describe('スレッドの Digest の目次', () => {
  test('6 件の更新は 5 件と「ほか 1 件」の 2 ターンに分かれ、古い更新から漏れなく、同じ版は 2 度渡らない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('はじめ'))
        yield* eventually('turn 1', turnsEnded(1))
        const parent = (yield* findParent(key))!
        const base = Date.now() - 60_000
        for (let i = 1; i <= 6; i++) {
          const thread = yield* ensureThread(parent, `1700.${i}`, 'user')
          yield* seedDigest(thread.id, 1, `見出し${i}`, base + i * 1000)
        }

        yield* runtime.receive(inbound('進めて'))
        yield* eventually('turn 2', turnsEnded(2))
        yield* runtime.receive(inbound('続き'))
        yield* eventually('turn 3', turnsEnded(3))
        yield* runtime.receive(inbound('さらに'))
        yield* eventually('turn 4', turnsEnded(4))
      }),
    )
    const [, second, third, fourth] = [0, 1, 2, 3].map((n) => firstPrompt(h, n))
    for (const i of [1, 2, 3, 4, 5]) expect(second).toContain(`見出し${i}`)
    expect(second).not.toContain('見出し6')
    expect(second).toContain('ほか 1 件')
    expect(third).toContain('見出し6')
    for (const i of [1, 2, 3, 4, 5]) expect(third).not.toContain(`見出し${i}`)
    expect(third).not.toContain('ほか')
    expect(fourth).not.toContain('見出し')
  })

  test('版が上がったスレッドだけ、次のターンでもう一度渡る。別の親のスレッドは渡らない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('はじめ'))
        yield* eventually('turn 1', turnsEnded(1))
        yield* runtime.receive(inbound('別の部屋', { room: 'c2' }))
        yield* eventually('turn 2', turnsEnded(2))
        const parent = (yield* findParent(key))!
        const otherParent = (yield* findParent({ ...key, room: 'c2' }))!
        const t1 = yield* ensureThread(parent, '1700.1', 'user')
        const t2 = yield* ensureThread(otherParent, '1700.2', 'user')
        yield* seedDigest(t1.id, 1, '最初の見出し', Date.now() - 5000)
        yield* seedDigest(t2.id, 1, '別の親の見出し', Date.now() - 4000)
        yield* runtime.receive(inbound('二回目'))
        yield* eventually('turn 3', turnsEnded(3))
        yield* seedDigest(t1.id, 2, '更新された見出し', Date.now() - 1000)
        yield* runtime.receive(inbound('三回目'))
        yield* eventually('turn 4', turnsEnded(4))
      }),
    )
    const third = firstPrompt(h, 2)
    const fourth = firstPrompt(h, 3)
    expect(third).toContain('最初の見出し')
    expect(third).not.toContain('別の親の見出し')
    expect(fourth).toContain('更新された見出し')
    expect(fourth).not.toContain('最初の見出し')
  })
})
