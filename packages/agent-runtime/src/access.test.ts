import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'

import { Deferred, Effect, Fiber } from 'effect'
import { z } from 'zod'

import { answerAccessRequestOnce, heldInput } from './access-requests.ts'
import { sessionPaths } from './paths.ts'
import { type InboundInput, type ReceiveOutcome, Runtime } from './runtime.ts'
import { accessRequests } from './schema.ts'
import { type Access, AgentRuntimeDb, findParent, insertSession, setAccess } from './store.ts'
import {
  type Harness,
  allConversations,
  allInbound,
  allSessions,
  allTurns,
  deliveredRows,
  disposeSandboxes,
  eventually,
  harness,
  timelineDm,
  inbound,
  onSharedDb,
  parked,
  pauseStatement,
  run,
  say,
  seedInbound,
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
  /** 保存するが、エージェントを起こさない */
  readonly kept?: true
}

const cases: readonly Case[] = [
  { name: 'dm-user', kind: 'dm', fromUser: true, mentioned: false, outcome: 'stored' },
  { name: 'dm-other', kind: 'dm', fromUser: false, mentioned: true, outcome: 'ignored' },
  {
    name: 'dm-everyone-other',
    kind: 'dm',
    access: 'everyone',
    fromUser: false,
    mentioned: true,
    outcome: 'ignored',
  },
  {
    name: 'none-user',
    kind: 'channel',
    fromUser: true,
    mentioned: true,
    outcome: 'access-requested',
  },
  {
    name: 'none-other',
    kind: 'channel',
    fromUser: false,
    mentioned: true,
    outcome: 'access-requested',
  },
  {
    name: 'none-unmentioned',
    kind: 'channel',
    fromUser: true,
    mentioned: false,
    outcome: 'ignored',
  },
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
    outcome: 'stored',
    kept: true,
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
    outcome: 'stored',
    kept: true,
  },
]

const keyOf = (room: string) => ({ channel: 'chat', agent: 'test-agent', room })

const fromChannel = (body: string, overrides: Partial<InboundInput>) =>
  inbound(body, {
    room: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    mentioned: true,
    ...overrides,
  })

describe('利用許可と応答の規則', () => {
  test('会話の種類、利用許可、送り手、メンションで、動くか、残すだけか、捨てるかが決まり、捨てた受信は保存されない', async () => {
    const h = harness(() => say('はい'))
    const stored = cases.filter((c) => c.outcome === 'stored').map((c) => c.name)
    const runs = cases.filter((c) => c.outcome === 'stored' && !c.kept).map((c) => c.name)
    const outcomes: Record<string, ReceiveOutcome> = {}
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        for (const c of cases) {
          if (c.access) yield* setAccess(keyOf(c.name), c.access)
          outcomes[c.name] = yield* runtime.receive(
            inbound('やあ', {
              room: c.name,
              conversationKind: c.kind,
              fromUser: c.fromUser,
              mentioned: c.mentioned,
              sender: c.fromUser ? 'user' : 'someone',
            }),
          )
        }
        yield* eventually('turns completed', turnsEnded(runs.length))
        yield* deliveredRows(runs.length)
        const rooms = new Map((yield* allConversations).map((c) => [c.id, c.room]))
        expect((yield* allInbound).map((m) => rooms.get(m.conversationId)!).toSorted()).toEqual(
          stored.toSorted(),
        )
      }),
    )
    expect(outcomes).toEqual(Object.fromEntries(cases.map((c) => [c.name, c.outcome])))
    expect(h.delivered.map((m) => m.room).toSorted()).toEqual(runs.toSorted())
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
  test('受信ごとに、自分の名前、会話の種類・名前・id・スレッドの根、送り手、メンションの有無、会話の人数が入る', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'everyone')
        yield* runtime.receive(
          fromChannel('<@UBOT> 調べて', {
            platformMessageId: '1.1',
            sender: 'U2',
            senderName: 'Alice',
            fromUser: false,
          }),
        )
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(
          fromChannel('<@UBOT> 待って', {
            threadRoot: '1.1',
            sender: 'U1',
            senderName: '持ち主',
            fromUser: true,
          }),
        )
        yield* eventually(
          'pushed',
          Effect.sync(() => promptsOf(h).length === 2),
        )
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    const conversation = { kind: 'thread', name: 'general', id: 'C1', threadRoot: '1.1' }
    const self = { name: 'test-agent' }
    expect(promptsOf(h)).toEqual([
      {
        self,
        conversation,
        sender: { name: 'Alice', id: 'U2', isUser: false, allowed: true },
        mentioned: true,
        humans: 1,
        text: '<@UBOT> 調べて',
      },
      {
        self,
        conversation,
        sender: { name: '持ち主', id: 'U1', isUser: true, allowed: true },
        mentioned: true,
        humans: 2,
        text: '<@UBOT> 待って',
      },
    ])
  })

  test('DM では、メンションが無くても利用者は許された送り手で、同じ人が続けて送っても人数は 1 のままである', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('ありがとう'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(inbound('もう一つ'))
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    const expected = {
      self: { name: 'test-agent' },
      conversation: { kind: 'dm', name: '利用者', id: 'c1' },
      sender: { name: '利用者', id: 'user', isUser: true, allowed: true },
      mentioned: false,
      humans: 1,
    }
    expect(promptsOf(h)).toEqual([
      { ...expected, text: 'ありがとう' },
      { ...expected, text: 'もう一つ' },
    ])
  })
})

const rootOf = (target: { room: string; agent: string }) => `root-${target.room}-${target.agent}`

const ask = (body: string, room: string, overrides: Partial<InboundInput> = {}) =>
  fromChannel(`<@UBOT> ${body}`, { room, ...overrides })

const other = { fromUser: false, sender: 'U2', senderName: 'Alice' }

const probeBody = '<@UBOT> 見回り'

const accessChecked = Effect.gen(function* () {
  yield* setAccess(keyOf('probe'), 'user')
  for (let n = 0; n < 3; n++) {
    const row = yield* seedInbound(fromChannel(probeBody, { room: 'probe', ...other }))
    yield* eventually(
      'access checked',
      Effect.map(allInbound, (rows) =>
        rows.some((m) => m.id === row!.id && m.outcome === 'interrupted'),
      ),
    )
  }
})

const outcomesOf = Effect.map(allInbound, (rows) =>
  rows.filter((m) => m.body !== probeBody).map((m) => [m.body, m.outcome]),
)

describe('利用許可を下げたとき', () => {
  test('未許可に下げると、その会話のその Agent のターンだけが止まって知らされ、戻すと同じ Session の文脈で答える', async () => {
    const h = harness((n) => (n === 3 ? say('続きです') : parked()))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const targets = [
          { room: 'C1', agent: 'test-agent' },
          { room: 'C2', agent: 'test-agent' },
          { room: 'C1', agent: 'a' },
        ]
        for (const [n, target] of targets.entries()) {
          yield* setAccess({ channel: 'chat', ...target }, 'user')
          yield* runtime.receive(
            ask('作業', target.room, { agent: target.agent, platformMessageId: rootOf(target) }),
          )
          yield* Effect.promise(() => h.sandbox.gate(n).reached('hold'))
        }

        yield* setAccess(keyOf('C1'), undefined)
        yield* eventually(
          'stopped',
          Effect.map(allTurns, (rows) => rows.some((t) => t.state === 'interrupted')),
        )
        yield* accessChecked
        expect((yield* allTurns).map((t) => t.state)).toEqual(['interrupted', 'running', 'running'])
        yield* deliveredRows(1)
        expect(h.delivered.map((m) => [m.room, m.agent, m.body])).toEqual([
          ['C1', 'test-agent', '作業を中断しました。'],
        ])

        yield* setAccess(keyOf('C1'), 'user')
        yield* runtime.receive(ask('続けて', 'C1', { threadRoot: rootOf(targets[0]!) }))
        yield* eventually(
          'answered',
          Effect.sync(() => h.delivered.some((m) => m.body === '続きです')),
        )
        expect((yield* allSessions).map((s) => s.status)).toEqual(['active', 'active', 'active'])
        h.sandbox.gate(1).release('hold')
        h.sandbox.gate(2).release('hold')
        yield* eventually(
          'others completed',
          Effect.map(allTurns, (rows) => rows.filter((t) => t.state === 'completed').length === 3),
        )
      }),
    )
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, false, false, true])
  })

  test('全員から利用者のみに下げると、ほかの人の待ちの受信は取り消され、利用者の待ちの受信は答えられる', async () => {
    const h = harness(() => say('答え'))
    const hold = h.sandbox.holdDispose()
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'everyone')
        yield* runtime.receive(ask('最初', 'C1', { ...other, platformMessageId: 'r1' }))
        yield* Effect.promise(() => hold.entered)
        yield* runtime.receive(ask('ほかの人の依頼', 'C1', { ...other, threadRoot: 'r1' }))
        yield* runtime.receive(ask('利用者の依頼', 'C1', { threadRoot: 'r1' }))

        yield* setAccess(keyOf('C1'), 'user')
        yield* eventually(
          'cancelled',
          Effect.map(allInbound, (rows) => rows.some((m) => m.outcome === 'interrupted')),
        )
        hold.release()
        yield* eventually('two turns completed', turnsEnded(2))
        expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
          ['<@UBOT> 最初', 'answered'],
          ['<@UBOT> ほかの人の依頼', 'interrupted'],
          ['<@UBOT> 利用者の依頼', 'answered'],
        ])
      }),
    )
  })

  test('下げた後に受けた受信のターンは、その後の利用許可の読み直しで止めない', async () => {
    const h = harness((n) => (n === 0 ? say('はい') : parked()))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'everyone')
        yield* runtime.receive(ask('最初', 'C1'))
        yield* eventually('first completed', turnsEnded(1))
        yield* setAccess(keyOf('C1'), 'user')
        yield* runtime.receive(ask('下げた後', 'C1'))
        yield* Effect.promise(() => h.sandbox.gate(1).reached('hold'))
        yield* accessChecked
        expect((yield* allTurns).map((t) => t.state)).toEqual(['completed', 'running'])
        h.sandbox.gate(1).release('hold')
        yield* eventually('second completed', turnsEnded(2))
      }),
    )
  })

  test('DM の利用許可は変えられないので、外そうとしても DM のターンは止まらない', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('作業', { room: 'D1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* setAccess(keyOf('D1'), undefined)
        yield* setAccess(keyOf('D1'), 'everyone')
        yield* accessChecked
        expect((yield* allTurns).map((t) => t.state)).toEqual(['running'])
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
  })

  test('Host が止まっている間に下げた利用許可でも、起動時に、動かない待ちの受信を取り消す', async () => {
    const h = harness(() => say('答え'))
    const seed = Effect.gen(function* () {
      const dirs = sessionPaths(h.agentDir, { id: 's1' })
      for (const dir of [dirs.configDir, dirs.workspaceDir, dirs.homeDir])
        mkdirSync(dir, { recursive: true })
      yield* setAccess(keyOf('C1'), 'user')
      const parent = yield* findParent(keyOf('C1'))
      yield* insertSession({ id: 's1', conversationId: parent!.id, status: 'active' })
      yield* seedInbound(ask('止まる前のほかの人の依頼', 'C1', other))
      yield* seedInbound(ask('止まる前の利用者の依頼', 'C1'))
    })
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* seed.pipe(Effect.provide(db))
        yield* boot(
          Effect.gen(function* () {
            yield* eventually('turn completed', turnsEnded(1))
            expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
              ['<@UBOT> 止まる前のほかの人の依頼', 'interrupted'],
              ['<@UBOT> 止まる前の利用者の依頼', 'answered'],
            ])
          }),
        )
      }),
    )
  })
})

describe('利用許可の読み直しと受信が重なったとき', () => {
  test('全員と読んだ受信は、スレッドの前の発言を読む間に下げられたら、下げた許可で判定し直し、そのスレッドには加わらず、下げた後のターンも止めない', async () => {
    const h = harness((n) => (n === 0 ? parked() : say('答え')))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'everyone')
        const reading = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const late = yield* runtime
          .receive(
            ask('ほかの人の依頼', 'C1', {
              ...other,
              threadRoot: 'r1',
              earlierInThread: Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as([]),
              ),
            }),
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(reading)
        yield* setAccess(keyOf('C1'), 'user')
        yield* runtime.receive(ask('下げた後', 'C1'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(late)).toBe('ignored')
        expect((yield* allConversations).some((c) => c.threadRoot === 'r1')).toBe(false)
        yield* accessChecked
        expect((yield* allTurns).map((t) => t.state)).toEqual(['running'])
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        expect(yield* outcomesOf).toEqual([['<@UBOT> 下げた後', 'answered']])
      }),
    )
  })

  test('枠を待つ間に下げられても、始めたターンは、そのときの利用許可が許さない人の受信を取らない', async () => {
    const h = harness((n) => (n === 0 ? parked() : say('答え')), {
      maxConcurrentTurns: 1,
      requestInterval: '1 hour',
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'user')
        yield* setAccess(keyOf('C2'), 'everyone')
        yield* runtime.receive(ask('作業', 'C1'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(ask('ほかの人の依頼', 'C2', other))
        yield* runtime.receive(ask('利用者の依頼', 'C2'))
        yield* setAccess(keyOf('C2'), 'user')
        h.sandbox.gate(0).release('hold')
        yield* eventually('owner answered', turnsEnded(2))
        expect(h.sandbox.spawns).toHaveLength(2)
        expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
          ['<@UBOT> 作業', 'answered'],
          ['<@UBOT> ほかの人の依頼', null],
          ['<@UBOT> 利用者の依頼', 'answered'],
        ])
      }),
    )
  })

  test('上げた後に許された人の受信は、動いているターンに押し込み、下げ戻すとそのターンを止める', async () => {
    const h = harness(() => parked())
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'user')
        yield* runtime.receive(ask('作業', 'C1', { platformMessageId: 'r1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* setAccess(keyOf('C1'), 'everyone')
        yield* runtime.receive(ask('ほかの人の依頼', 'C1', { ...other, threadRoot: 'r1' }))
        expect(h.sandbox.spawns).toHaveLength(1)
        yield* setAccess(keyOf('C1'), 'user')
        yield* eventually(
          'stopped',
          Effect.map(allTurns, (rows) => rows.map((t) => t.state).join() === 'interrupted'),
        )
        expect(yield* outcomesOf).toEqual([
          ['<@UBOT> 作業', 'interrupted'],
          ['<@UBOT> ほかの人の依頼', 'interrupted'],
        ])
      }),
    )
  })

  test('読み直しが表を読んだ後に、許された人の受信を押し込んで上げたターンは、上げただけなら止めない', async () => {
    const h = harness(() => parked())
    const pause = pauseStatement(
      (sql) => sql.startsWith('update "inbound_messages"') && sql.includes('not exists'),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'user')
        yield* runtime.receive(ask('作業', 'C1', { platformMessageId: 'r1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        pause.arm()
        yield* Effect.promise(() => pause.reached)
        yield* setAccess(keyOf('C1'), 'everyone')
        yield* runtime.receive(ask('許された人の依頼', 'C1', { ...other, threadRoot: 'r1' }))
        pause.resume()
        yield* accessChecked
        expect((yield* allTurns).map((t) => t.state)).toEqual(['running'])
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
      }),
      pause.transformer,
    )
  })

  test('上げた許可で読んだ受信は、押し込む前に下げられたら、動いているターンに押し込まず、そのターンも止めない', async () => {
    const h = harness(() => parked())
    const pause = pauseStatement((sql) => sql.startsWith('insert into "inbound_messages"'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'user')
        yield* runtime.receive(ask('作業', 'C1', { platformMessageId: 'r1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* setAccess(keyOf('C1'), 'everyone')
        pause.arm()
        const late = yield* runtime
          .receive(ask('ほかの人の依頼', 'C1', { ...other, threadRoot: 'r1' }))
          .pipe(Effect.forkChild)
        yield* Effect.promise(() => pause.reached)
        yield* setAccess(keyOf('C1'), 'user')
        yield* accessChecked
        pause.resume()
        expect(yield* Fiber.join(late)).toBe('stored')
        const rows = (yield* allInbound).filter((m) => m.body !== probeBody)
        expect(rows.map((m) => [m.body, m.turnId !== null])).toEqual([
          ['<@UBOT> 作業', true],
          ['<@UBOT> ほかの人の依頼', false],
        ])
        yield* accessChecked
        expect((yield* allTurns).map((t) => t.state)).toEqual(['running'])
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        expect(h.sandbox.spawns).toHaveLength(1)
        expect(yield* outcomesOf).toEqual([
          ['<@UBOT> 作業', 'answered'],
          ['<@UBOT> ほかの人の依頼', 'interrupted'],
        ])
      }),
      pause.transformer,
    )
  })

  test('上げた許可で起こす受信を読んだ後、ターンに割り当てる前に下げられたら、許されない人の受信でターンを始めない', async () => {
    const h = harness(() => say('答え'), { requestInterval: '1 hour' })
    const pause = pauseStatement(
      (sql) =>
        sql.startsWith('select') &&
        sql.includes('from "inbound_messages" where') &&
        sql.includes('"turn_id" is null'),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'everyone')
        pause.arm()
        yield* runtime.receive(ask('ほかの人の依頼', 'C1', { ...other, platformMessageId: 's1' }))
        yield* Effect.promise(() => pause.reached)
        yield* setAccess(keyOf('C1'), 'user')
        pause.resume()
        yield* runtime.receive(ask('利用者の依頼', 'C1', { threadRoot: 's1' }))
        yield* eventually(
          'owner answered',
          Effect.map(outcomesOf, (rows) =>
            rows.some(
              ([body, outcome]) => body === '<@UBOT> 利用者の依頼' && outcome === 'answered',
            ),
          ),
        )
        expect(yield* outcomesOf).toEqual([
          ['<@UBOT> ほかの人の依頼', null],
          ['<@UBOT> 利用者の依頼', 'answered'],
        ])
        expect(h.sandbox.spawns).toHaveLength(1)
      }),
      pause.transformer,
    )
  })

  test('下げる前の利用許可で動くターンには、下げた後の受信を押し込まず、止めた後の新しいターンで答える', async () => {
    const h = harness((n) => (n === 0 ? parked() : say('答え')), { requestInterval: '1 second' })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'everyone')
        yield* runtime.receive(ask('作業', 'C1', { platformMessageId: 'r1' }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* setAccess(keyOf('C1'), 'user')
        yield* runtime.receive(ask('下げた後', 'C1', { threadRoot: 'r1' }))
        yield* eventually(
          'two turns ended',
          Effect.map(
            allTurns,
            (rows) => rows.length === 2 && rows.every((t) => t.endedAt !== null),
          ),
        )
        expect((yield* allTurns).map((t) => t.state)).toEqual(['interrupted', 'completed'])
        expect(yield* outcomesOf).toEqual([
          ['<@UBOT> 作業', 'interrupted'],
          ['<@UBOT> 下げた後', 'answered'],
        ])
      }),
    )
  })
})

const allRequests = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(accessRequests)
})

describe('利用許可の依頼', () => {
  test('未許可の部屋の最初のメンションを残し、待っている間のメンションでは増やさない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(ask('一つ目', 'C1', { platformMessageId: '1.1' }))
        yield* runtime.receive(ask('二つ目', 'C1', { platformMessageId: '2.1', ...other }))
        yield* runtime.receive(ask('別の部屋', 'C2', { platformMessageId: '3.1' }))
        const rows = yield* allRequests
        expect(rows.map((r) => [r.room, r.mention?.body, r.answer])).toEqual([
          ['C1', '<@UBOT> 一つ目', null],
          ['C2', '<@UBOT> 別の部屋', null],
        ])
        expect(yield* allInbound).toEqual([])
      }),
    )
  })

  test('答えは 1 回だけ書かれ、許すと同じトランザクションで親の会話の利用許可が書かれる', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(ask('頼む', 'C1', { platformMessageId: '1.1' }))
        const [request] = yield* allRequests
        expect((yield* findParent(keyOf('C1')))?.access ?? undefined).toBeUndefined()

        expect(
          yield* answerAccessRequestOnce('other', request!.id, 'everyone', 'U1'),
        ).toBeUndefined()
        expect((yield* allRequests)[0]?.answer).toBeNull()

        const first = yield* answerAccessRequestOnce(request!.agent, request!.id, 'user', 'U1')
        expect([first?.answer, first?.answeredBy]).toEqual(['user', 'U1'])
        expect((yield* findParent(keyOf('C1')))?.access).toBe('user')

        const second = yield* answerAccessRequestOnce(request!.agent, request!.id, 'everyone', 'U1')
        expect(second?.answer).toBe('user')
        expect((yield* findParent(keyOf('C1')))?.access).toBe('user')
      }),
    )
  })

  test('許した部屋の親の会話は、依頼の id とは別の id で作られ、依頼の列を引き継がない', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(ask('一つ目', 'C1', { platformMessageId: '1.1' }))
        yield* runtime.receive(ask('二つ目', 'C2', { platformMessageId: '2.1' }))
        const second = (yield* allRequests).find((r) => r.room === 'C2')!
        yield* answerAccessRequestOnce(second.agent, second.id, 'everyone', 'U1')
        const conversations = yield* allConversations
        expect(second.id).toBe(2)
        expect(
          conversations.map((c) => [Number(c.id), c.room, c.access, c.kind, c.threadRoot]),
        ).toEqual([[1, 'C2', 'everyone', 'channel', '']])
      }),
    )
  })

  test('断ると利用許可は書かれず、その後のメンションは新しい依頼になる', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(ask('頼む', 'C1', { platformMessageId: '1.1' }))
        const [request] = yield* allRequests
        yield* answerAccessRequestOnce(request!.agent, request!.id, 'denied', 'U1')
        expect((yield* findParent(keyOf('C1')))?.access ?? undefined).toBeUndefined()
        expect(yield* runtime.receive(ask('もう一度', 'C1', { platformMessageId: '2.1' }))).toBe(
          'access-requested',
        )
        expect((yield* allRequests).map((r) => [r.answer, r.mention?.body])).toEqual([
          ['denied', '<@UBOT> 頼む'],
          [null, '<@UBOT> もう一度'],
        ])
      }),
    )
  })

  test('許可を待つメンションの添付ファイルは、流し直す受信にも付く', async () => {
    const h = harness(() => say('はい'))
    const attachments = [{ name: 'report.pdf', type: 'application/pdf', ref: 'F1', size: 10 }]
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(ask('読んで', 'C1', { attachments }))
        const [request] = yield* allRequests
        expect(heldInput(request!, request!.mention!).attachments).toEqual(attachments)
      }),
    )
  })
})
