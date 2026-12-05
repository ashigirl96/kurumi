import { describe, expect, test } from 'bun:test'

import { Effect } from 'effect'

import { type ConversationId, sessions } from '../schema.ts'
import { AgentRuntimeDb, ensureParent } from '../store.ts'
import { testDbLayer } from './db.ts'

const conversation = (channel: string, agent: string) =>
  ensureParent({ channel, agent, room: 'c1', kind: 'dm', name: null })

const session = (
  id: string,
  conversationId: ConversationId,
  status: 'active' | 'ended' = 'active',
) => ({ id, conversationId, status })

const run = <A, E>(effect: Effect.Effect<A, E, AgentRuntimeDb>) =>
  Effect.runPromise(effect.pipe(Effect.provide(testDbLayer)))

const insertSessions = (...rows: ReturnType<typeof session>[]) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    for (const row of rows) yield* db.insert(sessions).values(row)
  })

describe('sessions の active 一意制約', () => {
  test('同じ会話に active を 2 つ入れると失敗する', async () => {
    const failure = await run(
      Effect.gen(function* () {
        const { id } = yield* conversation('slack', 'a')
        return yield* Effect.flip(insertSessions(session('s1', id), session('s2', id)))
      }),
    )
    expect(String(failure.cause)).toContain('UNIQUE')
  })

  test('片方が ended なら入る', async () => {
    await run(
      Effect.gen(function* () {
        const { id } = yield* conversation('slack', 'a')
        yield* insertSessions(session('s1', id, 'ended'), session('s2', id))
      }),
    )
  })

  test('channel が違えば別の会話なので、それぞれに active を入れられる', async () => {
    await run(
      Effect.gen(function* () {
        const slack = yield* conversation('slack', 'a')
        const discord = yield* conversation('discord', 'a')
        yield* insertSessions(session('s1', slack.id), session('s2', discord.id))
      }),
    )
  })

  test('Agent が違えば別の会話なので、それぞれに active を入れられる', async () => {
    await run(
      Effect.gen(function* () {
        const a = yield* conversation('slack', 'a')
        const b = yield* conversation('slack', 'b')
        yield* insertSessions(session('s1', a.id), session('s2', b.id))
      }),
    )
  })
})
