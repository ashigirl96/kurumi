import { expect, test } from 'bun:test'

import { Deferred, Effect, Exit, Fiber, Logger } from 'effect'
import { TestClock } from 'effect/testing'

import type { Kurumi } from './kurumi.ts'
import type { FakeSandbox } from './testing/fake-sandbox.ts'
import { finishedRun, kurumiTest, quiesce, runIdOf, settled } from './testing/kurumi.ts'

type Host = Kurumi['Service']

const open = (kurumi: Host, sessionId?: string) =>
  kurumi.openShell({ sessionId, columns: 80, rows: 24, output: () => {} })

const refused = (kurumi: Host, sessionId?: string) => Effect.flip(open(kurumi, sessionId))

const idleSession = (kurumi: Host, sandbox: FakeSandbox) =>
  Effect.gen(function* () {
    const first = yield* kurumi.sendMessage({ text: 'hi' })
    const agent = yield* sandbox.run(0)
    agent.read()
    agent.answer('hello')
    yield* finishedRun(kurumi, runIdOf(first))
    return first.sessionId
  })

const sizes = (kurumi: Host, sessionId: string) =>
  Effect.map(kurumi.getSession(sessionId), (d) => [d.messages.length, d.runs.length])

test('Session を指定した Shell の間、その Session は Request・削除・2 つ目の Shell を SessionBusy（理由 shell）で断る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const sessionId = yield* idleSession(kurumi, t.sandbox)
      const shell = yield* open(kurumi, sessionId)
      const busy = { _tag: 'SessionBusy', id: sessionId, reason: { _tag: 'shell' } }

      expect(yield* Effect.flip(kurumi.sendMessage({ text: 'x', sessionId }))).toMatchObject(busy)
      expect(yield* Effect.flip(kurumi.removeSession(sessionId))).toMatchObject(busy)
      expect(yield* refused(kurumi, sessionId)).toMatchObject(busy)
      expect(t.sandbox.shells()).toHaveLength(1)

      yield* shell.close
      expect((yield* kurumi.sendMessage({ text: 'y', sessionId })).status._tag).toBe('delivered')
    }),
  ))

test('存在しない Session の Shell は SessionNotFound で断られ、Agent Sandbox を作らない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      expect(yield* refused(kurumi, crypto.randomUUID())).toMatchObject({ _tag: 'SessionNotFound' })
      expect(t.sandbox.shells()).toHaveLength(0)
    }),
  ))

test('Run が動いている Session では Shell を開けず、Session を指定しない Shell は Run と同時に開ける', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const a = yield* kurumi.sendMessage({ text: 'A' })
      yield* t.sandbox.run(0)
      expect(yield* refused(kurumi, a.sessionId)).toMatchObject({
        _tag: 'SessionBusy',
        reason: { _tag: 'running', runId: runIdOf(a) },
      })
      const free = yield* open(kurumi)
      const other = yield* open(kurumi)
      expect(t.sandbox.shells()).toHaveLength(2)
      yield* Effect.all([free.close, other.close])
    }),
  ))

test('Shell を閉じても、待ちの Request があっても Run は始まらず、Request は待ちのまま残る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const a = yield* kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      agent.crash()
      yield* finishedRun(kurumi, runIdOf(a))
      expect((yield* kurumi.getRequest(b.id)).status).toEqual({ _tag: 'pending', scheduled: false })

      const shell = yield* open(kurumi, a.sessionId)
      expect((yield* kurumi.getRequest(b.id)).status).toEqual({ _tag: 'pending', scheduled: false })
      yield* shell.close
      yield* quiesce
      expect(t.sandbox.runs()).toHaveLength(1)
      expect((yield* kurumi.getRequest(b.id)).status).toEqual({ _tag: 'pending', scheduled: false })
    }),
  ))

test('Shell は Run も Message も作らず、Run の名札と Internal API の資格情報を持たない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const sessionId = yield* idleSession(kurumi, t.sandbox)
      const before = yield* sizes(kurumi, sessionId)
      const shell = yield* open(kurumi, sessionId)
      const fake = yield* t.sandbox.shell(0)
      expect(fake.request.sessionId).toBe(sessionId)
      expect([...fake.request.credentials.keys()]).toEqual(['api.anthropic.com:443'])
      yield* shell.close
      expect(yield* sizes(kurumi, sessionId)).toEqual(before)
      expect(yield* kurumi.listRuns).toHaveLength(1)
    }),
  ))

test('anthropic の Connection が無くても Shell は開けるが、Request は断られる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.removeConnection('anthropic')
      const shell = yield* open(kurumi)
      expect(yield* Effect.flip(kurumi.sendMessage({ text: 'x' }))).toMatchObject({
        _tag: 'MessageRejected',
      })
      yield* shell.close
    }),
  ))

test('Shell の準備が失敗すると ShellRejected で断られ、Session の排他は残らない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const sessionId = yield* idleSession(kurumi, t.sandbox)
      t.sandbox.failSetup('no docker')
      expect(yield* refused(kurumi, sessionId)).toMatchObject({
        _tag: 'ShellRejected',
        message: 'no docker',
      })
      t.sandbox.failSetup(undefined)
      yield* (yield* open(kurumi, sessionId)).close
    }),
  ))

test('シェルが終わると exited が終了コードで終わり、そのときには Agent Sandbox の片付けと排他の解除が済んでいる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const sessionId = yield* idleSession(kurumi, t.sandbox)
      const shell = yield* open(kurumi, sessionId)
      const fake = yield* t.sandbox.shell(0)
      shell.write(new TextEncoder().encode('exit 7\n'))
      expect(yield* shell.exited).toBe(7)
      expect(fake.isReleased()).toBe(true)
      expect((yield* kurumi.sendMessage({ text: 'y', sessionId })).status._tag).toBe('delivered')
    }),
  ))

test('Shell の準備の途中で接続が切れると、準備を終えた Agent Sandbox は片付けられ、Session の排他も外れる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const sessionId = yield* idleSession(kurumi, t.sandbox)
      const hold = t.sandbox.holdShells()
      const opening = yield* Effect.forkChild(open(kurumi, sessionId))
      yield* hold.arrived
      yield* Fiber.interrupt(opening)
      hold.release()
      yield* (yield* t.sandbox.shell(0)).released
      yield* quiesce
      expect((yield* kurumi.sendMessage({ text: 'y', sessionId })).status._tag).toBe('delivered')
    }),
  ))

test('Host を止めると、開いている Shell は終わり、Agent Sandbox は片付けられる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const host = yield* t.open()
      const shell = yield* open(host.kurumi)
      const fake = yield* t.sandbox.shell(0)
      yield* host.stop
      expect(yield* shell.exited).toBeUndefined()
      expect(fake.isReleased()).toBe(true)
    }),
  ))

test('止めた Run の後に次の Run が予定されている Session では、Run が終わる一瞬にも Shell を開けない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        // Run の終わりを知らせる記録の時点は、次の Run の予定を持つ Session の排他が空であってはならない
        const attempts: Promise<Exit.Exit<unknown, unknown>>[] = []
        const sessionOf = { current: '' }
        const probe = Logger.make(({ message }) => {
          if (!String(message).includes('interrupted')) return
          attempts.push(Effect.runPromise(Effect.exit(open(host.kurumi, sessionOf.current))))
        })
        const host = yield* t
          .open()
          .pipe(Effect.provide(Logger.layer([probe], { mergeWithExisting: true })))
        t.sandbox.interrupts('ignore')
        const a = yield* host.kurumi.sendMessage({ text: 'A' })
        sessionOf.current = a.sessionId
        const agent = yield* t.sandbox.run(0)
        agent.read()
        const stopping = yield* Effect.forkChild(host.kurumi.cancelRun(runIdOf(a)))
        yield* Deferred.await(agent.interrupted)
        const c = yield* host.kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
        yield* TestClock.adjust('5 seconds')
        yield* Fiber.join(stopping)
        const next = yield* t.sandbox.run(1)
        next.read()
        next.answer('ok')
        yield* settled(host.kurumi, c.id)
        expect(attempts).toHaveLength(1)
        const [exit] = yield* Effect.promise(() => Promise.all(attempts))
        expect(Exit.isFailure(exit!)).toBe(true)
        expect(t.sandbox.shells()).toHaveLength(0)
      }),
    { testClock: true },
  ))

test('Shell は Agent を選んで開け、省くと Default Agent になり、Session を指定すると Session の Agent になり、食い違う Agent と知らない Agent は断られる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.createAgent('work')
      yield* kurumi.addGrant({ connection: 'anthropic', agent: 'work' })
      const plain = yield* kurumi.sendMessage({ text: 'plain' })
      const work = yield* kurumi.sendMessage({ text: 'work', agent: 'work' })
      const plainRun = yield* t.sandbox.run(0)
      const workRun = yield* t.sandbox.run(1)
      for (const [run, message] of [
        [plainRun, plain],
        [workRun, work],
      ] as const) {
        run.read()
        run.answer('ok')
        yield* finishedRun(kurumi, runIdOf(message))
      }
      const agentOfShell = (input: { sessionId?: string; agent?: string }) =>
        kurumi
          .openShell({ columns: 80, rows: 24, output: () => {}, sessionId: undefined, ...input })
          .pipe(
            Effect.flatMap((shell) =>
              Effect.as(shell.close, t.sandbox.shells().at(-1)!.request.agentId),
            ),
          )

      expect(yield* agentOfShell({ agent: 'work' })).toBe(workRun.agentId)
      expect(yield* agentOfShell({})).toBe(plainRun.agentId)
      expect(yield* agentOfShell({ sessionId: work.sessionId })).toBe(workRun.agentId)
      expect(yield* agentOfShell({ sessionId: work.sessionId, agent: 'work' })).toBe(
        workRun.agentId,
      )
      expect(
        yield* Effect.flip(agentOfShell({ sessionId: work.sessionId, agent: 'default' })),
      ).toMatchObject({ _tag: 'ShellRejected' })
      expect(yield* Effect.flip(agentOfShell({ agent: 'nobody' }))).toMatchObject({
        _tag: 'AgentNotFound',
      })
      expect(t.sandbox.shells()).toHaveLength(4)
    }),
  ))

test('Agent を選んだ Session を指定しない Shell は、その Agent の Run と、ほかの Shell と同時に開ける', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.createAgent('work')
      yield* kurumi.addGrant({ connection: 'anthropic', agent: 'work' })
      yield* kurumi.sendMessage({ text: 'work', agent: 'work' })
      yield* t.sandbox.run(0)
      const input = { columns: 80, rows: 24, output: () => {}, sessionId: undefined }
      const a = yield* kurumi.openShell({ ...input, agent: 'work' })
      const b = yield* kurumi.openShell({ ...input, agent: 'work' })
      const c = yield* kurumi.openShell(input)
      expect(t.sandbox.shells()).toHaveLength(3)
      yield* Effect.all([a.close, b.close, c.close])
    }),
  ))
