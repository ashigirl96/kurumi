import { afterEach, describe, expect, test } from 'bun:test'

import { Effect } from 'effect'
import { z } from 'zod'

import { type InboundInput, type ReceiveOutcome, Runtime } from './runtime.ts'
import { type Access, setAccess } from './store.ts'
import {
  type Harness,
  allInbound,
  allSessions,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  parked,
  run,
  say,
  turnEnded,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

type Case = {
  readonly name: string
  readonly kind: 'dm' | 'channel'
  readonly access?: Access
  readonly fromUser: boolean
  readonly mentioned: boolean
  readonly outcome: ReceiveOutcome
}

const cases: readonly Case[] = [
  { name: 'dm-user', kind: 'dm', fromUser: true, mentioned: false, outcome: 'stored' },
  { name: 'dm-other', kind: 'dm', fromUser: false, mentioned: true, outcome: 'ignored' },
  // DM の利用許可はいつも利用者のみで、表の行を見ない。
  {
    name: 'dm-everyone-other',
    kind: 'dm',
    access: 'everyone',
    fromUser: false,
    mentioned: true,
    outcome: 'ignored',
  },
  { name: 'none-user', kind: 'channel', fromUser: true, mentioned: true, outcome: 'not-allowed' },
  { name: 'none-other', kind: 'channel', fromUser: false, mentioned: true, outcome: 'ignored' },
  {
    name: 'user-user',
    kind: 'channel',
    access: 'user',
    fromUser: true,
    mentioned: true,
    outcome: 'stored',
  },
  {
    name: 'user-other',
    kind: 'channel',
    access: 'user',
    fromUser: false,
    mentioned: true,
    outcome: 'ignored',
  },
  {
    name: 'everyone-user',
    kind: 'channel',
    access: 'everyone',
    fromUser: true,
    mentioned: true,
    outcome: 'stored',
  },
  {
    name: 'everyone-other',
    kind: 'channel',
    access: 'everyone',
    fromUser: false,
    mentioned: true,
    outcome: 'stored',
  },
  {
    name: 'everyone-unmentioned',
    kind: 'channel',
    access: 'everyone',
    fromUser: true,
    mentioned: false,
    outcome: 'ignored',
  },
]

const keyOf = (conversation: string) => ({ channel: 'chat', conversation, agent: 'test-agent' })

const command = (body: string, conversation: string, fromUser: boolean) =>
  inbound(body, {
    conversation,
    conversationKind: 'channel',
    mentioned: true,
    fromUser,
    sender: fromUser ? 'user' : 'someone',
  })

const fromChannel = (body: string, overrides: Partial<InboundInput>) =>
  inbound(body, {
    conversation: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    mentioned: true,
    ...overrides,
  })

describe('利用許可と応答の規則', () => {
  test('会話の種類、利用許可、送り手、メンションで、動くか捨てるかが決まり、捨てた受信は保存されない', async () => {
    const h = harness(() => say('はい'))
    const runs = cases.filter((c) => c.outcome === 'stored').map((c) => c.name)
    const outcomes: Record<string, ReceiveOutcome> = {}
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        for (const c of cases) {
          if (c.access) yield* setAccess(keyOf(c.name), c.access)
          outcomes[c.name] = yield* runtime.receive(
            inbound('やあ', {
              conversation: c.name,
              conversationKind: c.kind,
              fromUser: c.fromUser,
              mentioned: c.mentioned,
              sender: c.fromUser ? 'user' : 'someone',
            }),
          )
        }
        yield* eventually('turns completed', turnsEnded(runs.length))
        expect((yield* allInbound).map((m) => m.conversation).toSorted()).toEqual(runs.toSorted())
      }),
    )
    expect(outcomes).toEqual(Object.fromEntries(cases.map((c) => [c.name, c.outcome])))
    expect(h.delivered.map((m) => m.conversation).toSorted()).toEqual(runs.toSorted())
  })

  test('/stop と /new は、全員の会話でも利用者だけが使え、未許可の会話でも利用者は使える', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('open'), 'everyone')
        yield* runtime.receive(command('作業', 'open', false))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        expect(yield* runtime.receive(command('/stop', 'open', false))).toBe('ignored')
        expect(yield* runtime.receive(command('/new', 'open', false))).toBe('ignored')
        expect(yield* runtime.receive(command('/stop', 'open', true))).toBe('stop')
        yield* eventually('interrupted', turnEnded('interrupted'))
        expect(yield* runtime.receive(command('/new', 'closed', true))).toBe('new-session')
        expect((yield* allSessions).map((s) => s.conversation)).toEqual(['open'])
      }),
    )
  })
})

const UserLine = z.object({
  type: z.literal('user'),
  message: z.object({ content: z.string() }),
})

const promptsOf = (h: Harness) =>
  h.sandbox.received(0).flatMap((line) => {
    const parsed = UserLine.safeParse(line)
    return parsed.success ? parsed.data.message.content.split('\n\n').map((m) => JSON.parse(m)) : []
  })

describe('Agent への入力', () => {
  test('受信ごとに、会話の種類、名前、id と、送り手の名前、id、利用者かどうかが入る', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'everyone')
        yield* runtime.receive(
          fromChannel('<@UBOT> 調べて', { sender: 'U2', senderName: 'Alice', fromUser: false }),
        )
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(
          fromChannel('<@UBOT> 待って', { sender: 'U1', senderName: '持ち主', fromUser: true }),
        )
        yield* eventually(
          'pushed',
          Effect.sync(() => promptsOf(h).length === 2),
        )
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    const conversation = { kind: 'channel', name: 'general', id: 'C1' }
    expect(promptsOf(h)).toEqual([
      { conversation, sender: { name: 'Alice', id: 'U2', isUser: false }, text: '<@UBOT> 調べて' },
      { conversation, sender: { name: '持ち主', id: 'U1', isUser: true }, text: '<@UBOT> 待って' },
    ])
  })
})
