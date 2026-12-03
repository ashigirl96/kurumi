import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'

import { Deferred, Effect, Fiber } from 'effect'
import { z } from 'zod'

import { accessWatch } from './access-watch.ts'
import { sessionPaths } from './paths.ts'
import { type InboundInput, type ReceiveOutcome, Runtime } from './runtime.ts'
import { type Access, findParent, insertSession, setAccess } from './store.ts'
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
  inbound,
  onSharedDb,
  parked,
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
        yield* Effect.sleep('300 millis')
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
        yield* Effect.sleep('1500 millis')
        expect((yield* allTurns).map((t) => t.state)).toEqual(['completed', 'running'])
        h.sandbox.gate(1).release('hold')
        yield* eventually('second completed', turnsEnded(2))
      }),
    )
  })

  test('全員と読んだ受信が、スレッドの前の発言を読む間に利用者のみへ下げられたら、その人の受信には答えない', async () => {
    const h = harness((n) => (n === 0 ? parked() : say('答え')))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(keyOf('C1'), 'everyone')
        const reading = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        // 加わる前の発言を Slack から読む間は、利用許可を読んだ後で、受信を保存する前である。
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
        // 利用者の受信が、下げたことを先に受信の側へ知らせる。
        yield* runtime.receive(ask('下げた後', 'C1'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(late)).toBe('stored')
        h.sandbox.gate(0).release('hold')
        yield* eventually(
          'both settled',
          Effect.map(allInbound, (rows) => rows.every((m) => m.outcome !== null)),
        )
        expect((yield* allInbound).map((m) => [m.body, m.outcome])).toEqual([
          ['<@UBOT> 下げた後', 'answered'],
          ['<@UBOT> ほかの人の依頼', 'interrupted'],
        ])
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
        yield* Effect.sleep('1500 millis')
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
  test('表を読んでから比べるまでに上げた許可で受信を通しても、下げたとは見なさない', () => {
    const watch = accessWatch()
    watch.read()('C1', 'user')
    const settle = watch.begin()
    watch.read()('C1', 'everyone')
    expect(settle(new Map([['C1', 'user']]))).toEqual([])
    expect(watch.begin()(new Map([['C1', 'everyone']]))).toEqual([])
    expect(watch.begin()(new Map([['C1', 'user']]))).toEqual(['C1'])
  })

  test('表を読んでから比べるまでに足した許可で受信を通しても、次の読みで下げたことを見逃さない', () => {
    const watch = accessWatch()
    const settle = watch.begin()
    watch.read()('C1', 'user')
    expect(settle(new Map())).toEqual([])
    expect(watch.begin()(new Map())).toEqual(['C1'])
  })

  test('全員を読んだ受信が、下げた後の受信より遅れて通るなら、読み直させ、下げた後の受信のターンを止めない', () => {
    const watch = accessWatch()
    watch.read()('C1', 'everyone')
    const admitA = watch.read()
    const admitB = watch.read()
    expect(watch.lowered('C1', 'user')).toBe(true)
    expect(watch.begin()(new Map([['C1', 'user']]))).toEqual(['C1'])
    expect(admitB('C1', 'user')).toBe(false)
    expect(watch.read()('C1', 'user')).toBe(true)
    expect(admitA('C1', 'everyone')).toBe(false)
    expect(watch.lowered('C1', 'user')).toBe(false)
    expect(watch.read()('C1', 'user')).toBe(true)
    expect(watch.begin()(new Map([['C1', 'user']]))).toEqual([])
  })

  test('初めての会話でも、全員を読んだ受信が、利用者のみを読んだ受信より遅れて通るなら、読み直させる', () => {
    const watch = accessWatch()
    const admitA = watch.read()
    const admitB = watch.read()
    expect(watch.lowered('C1', 'user')).toBe(false)
    expect(admitB('C1', 'user')).toBe(true)
    expect(admitA('C1', 'everyone')).toBe(false)
    expect(watch.begin()(new Map([['C1', 'user']]))).toEqual([])
  })

  test('別の会話の許可が変わっても、利用許可が変わらない読み直しがあっても、読み直させない', () => {
    const watch = accessWatch()
    watch.read()('C1', 'user')
    const admitA = watch.read()
    watch.read()('C2', 'everyone')
    expect(
      watch.begin()(
        new Map([
          ['C1', 'user'],
          ['C2', 'everyone'],
        ]),
      ),
    ).toEqual([])
    expect(admitA('C1', 'user')).toBe(true)
  })

  test('全員を読んだ受信が、下げる前に通っていれば、下げた後の読み直しでそのターンを止める', () => {
    const watch = accessWatch()
    const admitA = watch.read()
    expect(admitA('C1', 'everyone')).toBe(true)
    expect(watch.lowered('C1', 'user')).toBe(true)
    expect(watch.begin()(new Map([['C1', 'user']]))).toEqual(['C1'])
  })
})
