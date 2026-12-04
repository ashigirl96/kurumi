import { expect, test } from 'bun:test'

import { deleteAgentRows } from '@kurumi/agent-runtime/agent-removal'
import {
  accessRequests,
  controlRequests,
  conversations,
  gatewayRequests,
  inboundMessages,
  memoryConsolidations,
  occurrences,
  outboundMessages,
  outboundPosts,
  scheduleCards,
  scheduleNotices,
  Summary,
  schedules,
  sessions,
  toolCalls,
  turns,
} from '@kurumi/agent-runtime/schema'
import { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
import { Effect } from 'effect'

import { inMemory } from './test-support.ts'

const at = new Date(0)

// 1 つの Agent の全部の表に 1 行ずつ、外部キーでつながる形で書く。
const populate = (agent: string) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [parent] = yield* db
      .insert(conversations)
      .values({
        channel: 'slack',
        agent,
        room: 'D1',
        threadRoot: '',
        kind: 'dm',
        style: 'threads',
        access: 'user',
      })
      .returning()
    const [thread] = yield* db
      .insert(conversations)
      .values({
        channel: 'slack',
        agent,
        room: 'D1',
        threadRoot: '1.1',
        parentId: parent!.id,
        kind: 'dm',
        createdBy: 'user',
      })
      .returning()
    const sessionId = `s-${agent}`
    yield* db
      .insert(sessions)
      .values({ id: sessionId, conversationId: thread!.id, status: 'active' })
    const [turn] = yield* db.insert(turns).values({ sessionId, state: 'completed' }).returning()
    const turnId = turn!.id
    const [schedule] = yield* db
      .insert(schedules)
      .values({
        agent,
        conversationId: parent!.id,
        request: 'r',
        summary: Summary('r'),
        rule: { kind: 'once', at: '2030-01-01T00:00:00Z' },
        registrant: 'U1',
        registrantIsUser: true,
        lateLimitMs: 1,
        createdAt: at,
      })
      .returning()
    const [occurrence] = yield* db
      .insert(occurrences)
      .values({ scheduleId: schedule!.id, scheduledAt: at, recordedAt: at, outcome: 'woke' })
      .returning()
    yield* db
      .insert(scheduleNotices)
      .values({ scheduleId: schedule!.id, kind: 'registered', eventAt: at })
    yield* db.insert(inboundMessages).values({
      conversationId: parent!.id,
      platformMessageId: '1.1',
      sender: 'U1',
      mentioned: false,
      body: 'hi',
      receivedAt: at,
      turnId,
      occurrenceId: occurrence!.id,
    })
    const [outbound] = yield* db
      .insert(outboundMessages)
      .values({
        sessionId,
        turnId,
        kind: 'final',
        body: 'b',
        idempotencyKey: `k-${agent}`,
        state: 'delivered',
      })
      .returning()
    yield* db
      .insert(outboundPosts)
      .values({ outboundId: outbound!.id, conversationId: parent!.id, platformMessageId: '2.2' })
    yield* db
      .insert(scheduleCards)
      .values({ scheduleId: schedule!.id, turnId, outboundId: outbound!.id })
    yield* db.insert(toolCalls).values({
      toolUseId: `t-${agent}`,
      turnId,
      toolName: 'Bash',
      inputSummary: 'ls',
      startedAt: at,
    })
    yield* db.insert(gatewayRequests).values({ turnId, agent, route: 'cli', startedAt: at })
    yield* db.insert(accessRequests).values({
      channel: 'slack',
      agent,
      room: 'C1',
      mention: {
        platformMessageId: '1.1',
        sender: 'U1',
        senderName: 'u',
        fromUser: true,
        conversationKind: 'channel',
        conversationName: 'c',
        body: 'b',
        receivedAtMs: 0,
      },
      createdAt: at,
    })
    yield* db.insert(memoryConsolidations).values({
      agent,
      backup: 'b',
      outcome: 'merged',
      conflicts: '[]',
      startedAt: at,
      endedAt: at,
    })
    yield* db
      .insert(controlRequests)
      .values({ kind: 'reset', agent, conversationId: parent!.id, sessionId, requestedAt: at })
    yield* db.insert(controlRequests).values({ kind: 'stop', agent, requestedAt: at })
  })

const tables = [
  conversations,
  sessions,
  turns,
  schedules,
  scheduleCards,
  occurrences,
  scheduleNotices,
  inboundMessages,
  outboundMessages,
  outboundPosts,
  toolCalls,
  gatewayRequests,
  accessRequests,
  memoryConsolidations,
  controlRequests,
] as const

test('deleteAgentRows removes every row of one agent, leaves the other agent whole, and can run again', async () => {
  const counts = await inMemory(
    Effect.gen(function* () {
      const db = yield* AgentRuntimeDb
      yield* populate('work')
      yield* populate('kurumi')
      const count = Effect.gen(function* () {
        const out: number[] = []
        for (const t of tables) out.push((yield* db.select().from(t)).length)
        return out
      })
      const before = yield* count
      yield* deleteAgentRows('work')
      yield* deleteAgentRows('work')
      const after = yield* count
      const left = yield* db.select().from(controlRequests)
      return { before, after, left: left.map((r) => [r.agent, r.kind, r.handledAt] as const) }
    }),
  )
  expect(counts.before).toEqual([4, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 4])
  expect(counts.after).toEqual([2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 3])
  expect(counts.left.filter(([agent]) => agent === 'work')).toEqual([['work', 'stop', null]])
})
