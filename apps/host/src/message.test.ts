import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import type { Kurumi } from './kurumi.ts'
import type { FakeRun, FakeSandbox } from './testing/fake-sandbox.ts'
import {
  finishedRun,
  type Harness,
  kurumiTest,
  quiesce,
  runIdOf,
  settled,
  until,
} from './testing/kurumi.ts'

type Host = Kurumi['Service']

const texts = (run: FakeRun, side: 'read' | 'unread' = 'read') =>
  run.prompts()[side].map((p) => p.text)

const statusOf = (kurumi: Host, id: string) => Effect.map(kurumi.getMessage(id), (m) => m.status)

const refused = (kurumi: Host, text: string, sessionId: string) =>
  Effect.flip(kurumi.sendMessage({ text, sessionId }))

const interrupted = (run: FakeRun) => Deferred.isDone(run.interrupted)

const readingBWithCQueued = (kurumi: Host, sandbox: FakeSandbox) =>
  Effect.gen(function* () {
    const a = yield* kurumi.sendMessage({ text: 'A' })
    const agent = yield* sandbox.run(0)
    agent.read()
    const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
    const c = yield* kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
    agent.answer('one')
    agent.read(1)
    return { a, b, c, agent, run: runIdOf(a) }
  })

const closedRun = (kurumi: Host, sandbox: FakeSandbox) =>
  Effect.gen(function* () {
    const release = sandbox.holdExit()
    const a = yield* kurumi.sendMessage({ text: 'A' })
    const agent = yield* sandbox.run(0)
    agent.read()
    agent.answer('one')
    return { a, agent, release }
  })

const idleSession = (kurumi: Host, sandbox: FakeSandbox) =>
  Effect.gen(function* () {
    const first = yield* kurumi.sendMessage({ text: 'hi' })
    const agent = yield* sandbox.run(0)
    agent.read()
    agent.answer('hello')
    yield* finishedRun(kurumi, runIdOf(first))
    return first.sessionId
  })

const hosts = (t: Harness) => t.open()

test('Reply は答えた Message と一緒に返り、Session の詳細は Message と Reply を受け付けた順で返し、Run は prompt を持たず自分の Reply を返す', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const sent = yield* kurumi.sendMessage({ text: 'ping' })
      const first = yield* t.sandbox.run(0)
      first.read()
      first.answer('pong')
      const answered = yield* settled(kurumi, sent.id)
      expect(answered.status).toEqual({
        _tag: 'answered',
        runId: runIdOf(sent),
        replyId: expect.any(String),
      })
      const reply = answered.reply!
      expect(reply).toEqual({
        id: answered.status._tag === 'answered' ? answered.status.replyId : '',
        runId: runIdOf(sent),
        createdAt: expect.any(Number),
        ok: true,
        _tag: 'reply',
        text: 'pong',
        requestIds: [sent.id],
      })

      const run = yield* finishedRun(kurumi, runIdOf(sent))
      expect(run.status).toEqual({ _tag: 'succeeded' })
      expect(run.replies).toEqual([reply])
      expect(run).not.toHaveProperty('prompt')

      const next = yield* kurumi.sendMessage({ text: 'again', sessionId: sent.sessionId })
      const second = yield* t.sandbox.run(1)
      second.read()
      second.answer('pong')
      yield* settled(kurumi, next.id)
      const detail = yield* kurumi.getSession(sent.sessionId)
      expect(detail.messages.map((m) => [m._tag, m.text])).toEqual([
        ['request', 'ping'],
        ['reply', 'pong'],
        ['request', 'again'],
        ['reply', 'pong'],
      ])
      expect(detail).not.toHaveProperty('replies')
      expect(detail.runs.map((r) => r.replies.length)).toEqual([1, 1])
    }),
  ))

test('Session の詳細は Request と Reply を記録した順で返し、Reply は答えた Request を参照で示す', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const a = yield* kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      agent.answer('one')
      yield* settled(kurumi, a.id)
      const c = yield* kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
      agent.read(1)
      agent.answer('b')
      agent.read()
      agent.answer('c')
      yield* finishedRun(kurumi, runIdOf(a))

      const { messages } = yield* kurumi.getSession(a.sessionId)
      expect(
        messages.map((m) =>
          m._tag === 'request' ? m.text : `${m.text} <- ${m.requestIds.join()}`,
        ),
      ).toEqual(['A', 'B', `one <- ${a.id}`, 'C', `b <- ${b.id}`, `c <- ${c.id}`])
      for (const m of messages) if (m._tag === 'request') expect(m.status._tag).toBe('answered')
    }),
  ))

test('存在しない Session と、削除中と古い Agent Sandbox の停止を確かめられない Session への Message は断られ、保存されない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* hosts(t)
        const sid = yield* idleSession(kurumi, t.sandbox)

        const missing = crypto.randomUUID()
        expect(yield* refused(kurumi, 'lost', missing)).toMatchObject({
          _tag: 'SessionNotFound',
          id: missing,
        })

        t.sandbox.leftover(sid)
        expect(yield* refused(kurumi, 'stale', sid)).toMatchObject({
          _tag: 'SessionBusy',
          id: sid,
          reason: { _tag: 'staleSandbox' },
        })
        const detail = yield* kurumi.getSession(sid)
        expect(detail.messages.map((m) => m.text)).toEqual(['hi', 'hello'])

        t.sandbox.leftover(sid, true)
        const hold = t.sandbox.holdClear()
        const removing = yield* Effect.forkChild(kurumi.removeSession(sid))
        yield* hold.arrived
        expect(yield* refused(kurumi, 'removing', sid)).toMatchObject({
          _tag: 'SessionBusy',
          id: sid,
          reason: { _tag: 'removing' },
        })
        hold.release()
        yield* Fiber.join(removing)
        expect(yield* kurumi.listSessions).toEqual([])
        expect(t.sandbox.runs()).toHaveLength(1)
      }),
    { expectWarnings: ['could not confirm the old agent sandbox'] },
  ))

for (const target of ['新しい Session', '動いていない既存の Session'] as const) {
  test(`Message を保存した後で Run の記録に失敗しても、断らずに待ちとして受け付け、次に送る Message と一緒に処理される（${target}）`, () =>
    kurumiTest(
      (t) =>
        Effect.gen(function* () {
          const { kurumi, home } = yield* hosts(t)
          const sid =
            target === '新しい Session' ? undefined : yield* idleSession(kurumi, t.sandbox)
          const started = t.sandbox.runs().length
          const db = new Database(join(home, 'kurumi.db'))
          db.run(
            "create trigger runs_full before insert on runs begin select raise(abort, 'disk is full'); end",
          )
          const a = yield* kurumi.sendMessage({ text: 'A', sessionId: sid })
          expect(a.status).toEqual({ _tag: 'pending', scheduled: false })
          expect(yield* kurumi.getMessage(a.id)).toEqual(a)
          const stored = yield* kurumi.getSession(a.sessionId)
          expect(stored.session.runningRunId).toBeUndefined()
          expect(stored.messages.map((m) => m.text)).toEqual([...(sid ? ['hi', 'hello'] : []), 'A'])
          expect(t.sandbox.runs()).toHaveLength(started)

          db.run('drop trigger runs_full')
          db.close()
          const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
          const agent = yield* t.sandbox.run(started)
          agent.read()
          agent.answer('both')
          yield* Effect.all([settled(kurumi, a.id), settled(kurumi, b.id)])
          expect(texts(agent)).toEqual(['A', 'B'])
        }),
      { expectWarnings: ['could not start a run for session'] },
    ))
}

test('古い Agent Sandbox の確認の間に同じ Session へ送った Message は、確認が済むまで待ち、断られずに処理される', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const sid = yield* idleSession(kurumi, t.sandbox)
      const hold = t.sandbox.holdClear()
      const b = yield* Effect.forkChild(kurumi.sendMessage({ text: 'B', sessionId: sid }))
      yield* hold.arrived
      const c = yield* Effect.forkChild(kurumi.sendMessage({ text: 'C', sessionId: sid }))
      yield* quiesce
      expect(t.sandbox.runs()).toHaveLength(1)
      expect(c.pollUnsafe()).toBeUndefined()
      hold.release()
      const [acceptedB, acceptedC] = yield* Effect.all([Fiber.join(b), Fiber.join(c)])
      const agent = yield* t.sandbox.run(1)
      agent.read()
      agent.answer('both')
      yield* Effect.all([settled(kurumi, acceptedB.id), settled(kurumi, acceptedC.id)])
      expect(texts(agent)).toEqual(['B', 'C'])
    }),
  ))

test('Run が終わって次の Run のために古い Agent Sandbox を確かめている間に送った Message は、確認が済むまで待ち、断られずに処理される', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const { a, agent, release } = yield* closedRun(kurumi, t.sandbox)
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      expect(b.status).toEqual({ _tag: 'pending', scheduled: true })
      const hold = t.sandbox.holdClear()
      release()
      yield* hold.arrived
      const c = yield* Effect.forkChild(kurumi.sendMessage({ text: 'C', sessionId: a.sessionId }))
      yield* quiesce
      expect(c.pollUnsafe()).toBeUndefined()
      hold.release()
      const acceptedC = yield* Fiber.join(c)
      const next = yield* t.sandbox.run(1)
      next.read()
      next.answer('both')
      yield* Effect.all([settled(kurumi, b.id), settled(kurumi, acceptedC.id)])
      expect([texts(agent), texts(next)]).toEqual([['A'], ['B', 'C']])
    }),
  ))

test('古い Agent Sandbox の確認が失敗すると、待っていた Message も、確認のきっかけの Message と同じく断られ、保存されない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* hosts(t)
        const sid = yield* idleSession(kurumi, t.sandbox)
        t.sandbox.down()
        const hold = t.sandbox.holdClear()
        const b = yield* Effect.forkChild(refused(kurumi, 'B', sid))
        yield* hold.arrived
        const c = yield* Effect.forkChild(refused(kurumi, 'C', sid))
        yield* quiesce
        expect(c.pollUnsafe()).toBeUndefined()
        hold.release()
        for (const failure of yield* Effect.all([Fiber.join(b), Fiber.join(c)]))
          expect(failure).toMatchObject({
            _tag: 'SessionBusy',
            id: sid,
            reason: { _tag: 'staleSandbox' },
          })

        t.sandbox.down(false)
        expect((yield* kurumi.getSession(sid)).messages.map((m) => m.text)).toEqual(['hi', 'hello'])
        const d = yield* kurumi.sendMessage({ text: 'D', sessionId: sid })
        const agent = yield* t.sandbox.run(1)
        agent.read()
        agent.answer('ok')
        yield* settled(kurumi, d.id)
        expect(texts(agent)).toEqual(['D'])
      }),
    { expectWarnings: ['could not confirm the old agent sandbox'] },
  ))

test('Run が動いている Session に送った Message は、待ちにならずにその Run に渡って処理中になり、Agent は同じ Run の中で 1 度だけ受け取って答える', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const a = yield* kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      expect(b.status).toEqual({ _tag: 'delivered', runId: runIdOf(a) })
      expect((yield* kurumi.getMessage(b.id)).status).toEqual({
        _tag: 'delivered',
        runId: runIdOf(a),
      })
      expect(yield* kurumi.listRuns).toHaveLength(1)

      agent.answer('one')
      agent.read()
      agent.answer('two')
      const [afterA, afterB] = yield* Effect.all([settled(kurumi, a.id), settled(kurumi, b.id)])
      expect(runIdOf(afterB)).toBe(runIdOf(a))
      expect(afterA.reply).toMatchObject({ text: 'one', requestIds: [a.id] })
      expect(afterB.reply).toMatchObject({ text: 'two', requestIds: [b.id] })
      const run = yield* finishedRun(kurumi, runIdOf(a))
      expect(run.status).toEqual({ _tag: 'succeeded' })
      expect(run.replies.map((r) => r.text)).toEqual(['one', 'two'])
      expect(t.sandbox.runs()).toHaveLength(1)
      expect(texts(agent)).toEqual(['A', 'B'])
      expect(yield* interrupted(agent)).toBe(false)
    }),
  ))

test('Agent が途中で渡された Message を前の Message と一緒に答えると、その Reply は両方の Message に結ばれ、両方が返事済みになる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const a = yield* kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      agent.read()
      agent.answer('both')
      const [afterA, afterB] = yield* Effect.all([settled(kurumi, a.id), settled(kurumi, b.id)])
      for (const m of [afterA, afterB]) {
        expect(m.status).toEqual({
          _tag: 'answered',
          runId: runIdOf(a),
          replyId: expect.any(String),
        })
        expect(m.reply).toMatchObject({ ok: true, text: 'both', requestIds: [a.id, b.id] })
      }
      expect(afterA.reply).toEqual(afterB.reply)
      const run = yield* finishedRun(kurumi, runIdOf(a))
      expect(run.status).toEqual({ _tag: 'succeeded' })
      expect(run.replies).toEqual([afterA.reply!])
      expect((yield* kurumi.getSession(a.sessionId)).messages).toEqual([
        expect.objectContaining({ id: a.id }),
        expect.objectContaining({ id: b.id }),
        afterA.reply!,
      ])
      expect(t.sandbox.runs()).toHaveLength(1)
    }),
  ))

test('result の直後でも、渡した Message に返事の無いものが残る間は入力を締め切らず、そのとき送った Message も同じ Run が 1 度だけ受け取って答える', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const a = yield* kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      agent.answer('one')
      yield* settled(kurumi, a.id)
      const c = yield* kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
      expect(c.status).toEqual({ _tag: 'delivered', runId: runIdOf(a) })

      agent.read(1)
      agent.answer('b')
      agent.read()
      agent.answer('c')
      const [afterB, afterC] = yield* Effect.all([settled(kurumi, b.id), settled(kurumi, c.id)])
      expect(runIdOf(afterB)).toBe(runIdOf(a))
      expect(runIdOf(afterC)).toBe(runIdOf(a))
      expect((yield* finishedRun(kurumi, runIdOf(a))).replies.map((r) => r.text)).toEqual([
        'one',
        'b',
        'c',
      ])
      expect(t.sandbox.runs()).toHaveLength(1)
      expect(texts(agent)).toEqual(['A', 'B', 'C'])
    }),
  ))

test('入力を締め切った後、Run が片付き終わる前に受け付けた Message は待ちになり、Agent に渡らず、その Run が終わった後の次の Run が 1 度だけ渡して答える', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const { a, agent, release } = yield* closedRun(kurumi, t.sandbox)
      expect((yield* kurumi.getRun(runIdOf(a))).status._tag).toBe('running')
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      expect(b.status).toEqual({ _tag: 'pending', scheduled: true })
      expect(texts(agent)).toEqual(['A'])

      release()
      const next = yield* t.sandbox.run(1)
      next.read()
      next.answer('two')
      const afterB = yield* settled(kurumi, b.id)
      expect(runIdOf(afterB)).not.toBe(runIdOf(a))
      expect(afterB.reply).toMatchObject({ requestIds: [b.id] })
      expect((yield* finishedRun(kurumi, runIdOf(a))).status).toEqual({ _tag: 'succeeded' })
      expect((yield* finishedRun(kurumi, runIdOf(afterB))).status).toEqual({ _tag: 'succeeded' })
      expect([texts(agent), texts(next)]).toEqual([['A'], ['B']])
    }),
  ))

test('締め切る前に Agent が落ちた後、Run が片付く前に受け付けた Message は、Agent に渡らずに待ちになり、その Run が終わった後に自動で始まる次の Run が 1 度だけ渡して答える', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const release = t.sandbox.holdExit()
      const a = yield* kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      agent.crash()
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      expect(b.status).toEqual({ _tag: 'pending', scheduled: true })
      expect((yield* statusOf(kurumi, a.id))._tag).toBe('delivered')

      release()
      const next = yield* t.sandbox.run(1)
      next.read()
      next.answer('ok')
      const afterB = yield* settled(kurumi, b.id)
      expect(afterB.status._tag).toBe('answered')
      expect(runIdOf(afterB)).not.toBe(runIdOf(a))
      expect((yield* finishedRun(kurumi, runIdOf(a))).status._tag).toBe('failed')
      expect(yield* statusOf(kurumi, a.id)).toEqual({ _tag: 'unanswered', runId: runIdOf(a) })
      expect([texts(agent), texts(next)]).toEqual([['A'], ['B']])
    }),
  ))

test('Run の途中で渡した Message も、Host を kill -9 で止めて起こし直すと、読まれたものは返事なしに、読まれていないものは待ちになり、Run は始まらない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* hosts(t)
        const { a, b, c, run } = yield* readingBWithCQueued(kurumi, t.sandbox)
        const again = yield* t.open(t.crashImage())

        expect((yield* again.kurumi.getMessage(a.id)).status._tag).toBe('answered')
        expect(yield* statusOf(again.kurumi, b.id)).toEqual({ _tag: 'unanswered', runId: run })
        expect(yield* statusOf(again.kurumi, c.id)).toEqual({ _tag: 'pending', scheduled: false })
        yield* TestClock.adjust('1 hour')
        expect(t.sandbox.runs()).toHaveLength(1)
      }),
    { testClock: true },
  ))

test('Host を kill -9 で止めて起こし直したとき、待ちの Message が残っていても Run は始まらず、次に Message を送ると残りも古い順に処理される', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* hosts(t)
        const a = yield* kurumi.sendMessage({ text: 'A' })
        const first = yield* t.sandbox.run(0)
        first.read()
        const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
        const again = yield* t.open(t.crashImage())

        yield* TestClock.adjust('1 hour')
        expect(t.sandbox.runs()).toHaveLength(1)
        expect(yield* statusOf(again.kurumi, a.id)).toEqual({
          _tag: 'unanswered',
          runId: runIdOf(a),
        })
        expect(yield* statusOf(again.kurumi, b.id)).toEqual({ _tag: 'pending', scheduled: false })

        const c = yield* again.kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
        expect(c.status._tag).toBe('delivered')
        const next = yield* t.sandbox.run(1)
        next.read(1)
        next.answer('b')
        next.read()
        next.answer('c')
        const [afterB, afterC] = yield* Effect.all([
          settled(again.kurumi, b.id),
          settled(again.kurumi, c.id),
        ])
        expect(runIdOf(afterB)).toBe(runIdOf(c))
        expect(runIdOf(afterC)).toBe(runIdOf(c))
        expect([texts(first), texts(next)]).toEqual([['A'], ['B', 'C']])
        const run = yield* finishedRun(again.kurumi, runIdOf(c))
        expect(run.status).toEqual({ _tag: 'succeeded' })
        expect(run.replies.map((r) => r.requestIds)).toEqual([[b.id], [c.id]])
      }),
    { testClock: true },
  ))

test('Host を止めるとき、待ちの Message のために次の Run を始めず、起こし直した後も待ちのまま残る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const host = yield* hosts(t)
      const a = yield* host.kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      const b = yield* host.kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      yield* host.stop
      expect(t.sandbox.runs()).toHaveLength(1)

      const again = yield* t.open()
      expect(yield* statusOf(again.kurumi, a.id)).toEqual({ _tag: 'unanswered', runId: runIdOf(a) })
      expect(yield* statusOf(again.kurumi, b.id)).toEqual({ _tag: 'pending', scheduled: false })
      yield* quiesce
      expect(t.sandbox.runs()).toHaveLength(1)
    }),
  ))

test('Run の途中で Host を止めると、Run は Host が中断したことになり、読まれた Message は返事なしに、読まれていない Message は待ちに残り、起こし直しても Run は始まらない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const host = yield* hosts(t)
      const { a, b, c, run } = yield* readingBWithCQueued(host.kurumi, t.sandbox)
      yield* host.stop

      const again = yield* t.open()
      expect((yield* again.kurumi.getRun(run)).status).toEqual({ _tag: 'interrupted', by: 'host' })
      expect(yield* statusOf(again.kurumi, b.id)).toEqual({ _tag: 'unanswered', runId: run })
      expect(yield* statusOf(again.kurumi, c.id)).toEqual({ _tag: 'pending', scheduled: false })
      yield* quiesce
      expect(t.sandbox.runs()).toHaveLength(1)

      const d = yield* again.kurumi.sendMessage({ text: 'D', sessionId: a.sessionId })
      const next = yield* t.sandbox.run(1)
      next.read()
      next.answer('ok')
      yield* Effect.all([settled(again.kurumi, c.id), settled(again.kurumi, d.id)])
      expect(texts(next)).toEqual(['C', 'D'])
    }),
  ))

test('Reply の直後に Host を kill -9 で止めても、Reply があるのに待ちの Message も、Reply の無い返事済みの Message も残らない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* hosts(t)
        const a = yield* kurumi.sendMessage({ text: 'A' })
        const first = yield* t.sandbox.run(0)
        first.read()
        const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
        const second = yield* t.open(t.crashImage())

        const c = yield* second.kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
        const next = yield* t.sandbox.run(1)
        next.read(1)
        next.answer('one')
        yield* settled(second.kurumi, b.id)
        next.read()
        const last = yield* t.open(t.crashImage(second.home))

        const detail = yield* last.kurumi.getSession(a.sessionId)
        const requests = detail.messages.flatMap((m) => (m._tag === 'request' ? [m] : []))
        const replies = detail.messages.filter((m) => m._tag === 'reply')
        const answered = requests.filter((m) => m.status._tag === 'answered')
        expect(answered.map((m) => m.id)).toEqual([b.id])
        expect(replies).toEqual([expect.objectContaining({ text: 'one', requestIds: [b.id] })])
        for (const m of answered) expect(m.reply).toEqual(replies[0])
        expect(requests.filter((m) => m.status._tag === 'pending')).toEqual([])
        expect((yield* statusOf(last.kurumi, c.id))._tag).toBe('unanswered')
        expect((yield* statusOf(last.kurumi, a.id))._tag).toBe('unanswered')
      }),
    { testClock: true },
  ))

test('error の Reply があっても、Run は渡した Message のすべてに Reply が付くと入力を閉じて成功で終わる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const one = yield* kurumi.sendMessage({ text: 'one' })
      const first = yield* t.sandbox.run(0)
      first.read()
      first.answer('turn limit', { error: 'error_max_turns' })
      const limited = yield* settled(kurumi, one.id)
      expect(limited.reply).toMatchObject({
        ok: false,
        error: 'error_max_turns',
        text: 'turn limit',
      })
      expect((yield* finishedRun(kurumi, runIdOf(limited))).status).toEqual({ _tag: 'succeeded' })

      const two = yield* kurumi.sendMessage({ text: 'two' })
      const second = yield* t.sandbox.run(1)
      second.read()
      second.answer('API Error: 500', { error: 'model_error' })
      const failed = yield* settled(kurumi, two.id)
      expect(failed.reply).toMatchObject({
        ok: false,
        error: 'model_error',
        text: 'API Error: 500',
      })
      expect((yield* finishedRun(kurumi, runIdOf(failed))).status).toEqual({ _tag: 'succeeded' })
    }),
  ))

test('どの Request も示さない処理の結果は、Message にならず、Run が文・成否・失敗の種類・時刻とともに返し、Run を締め切らない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* hosts(t)
        const sent = yield* kurumi.sendMessage({ text: 'ping' })
        const agent = yield* t.sandbox.run(0)
        agent.read()
        yield* TestClock.adjust('1 second')
        agent.answer('background task finished', { ids: [] })
        yield* TestClock.adjust('1 second')
        agent.answer('', { ids: [], error: 'error_during_execution' })
        const running = yield* kurumi.getRun(runIdOf(sent))
        expect(running.results).toEqual([
          { createdAt: running.startedAt + 1_000, ok: true, text: 'background task finished' },
          {
            createdAt: running.startedAt + 2_000,
            ok: false,
            error: 'error_during_execution',
            text: '',
          },
        ])
        expect(running.replies).toEqual([])
        expect(yield* statusOf(kurumi, sent.id)).toEqual({
          _tag: 'delivered',
          runId: runIdOf(sent),
        })

        agent.answer('pong')
        const run = yield* finishedRun(kurumi, runIdOf(sent))
        expect(run.status).toEqual({ _tag: 'succeeded' })
        expect(run.results).toHaveLength(2)
        expect(run.replies.map((r) => r.text)).toEqual(['pong'])
        const detail = yield* kurumi.getSession(sent.sessionId)
        expect(detail.messages.map((m) => [m._tag, m.text])).toEqual([
          ['request', 'ping'],
          ['reply', 'pong'],
        ])
      }),
    { testClock: true },
  ))

test('止められた Run と落ちた Run の、Reply の無い Message は返事なしになり、次の Run に渡らない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const stopped = yield* kurumi.sendMessage({ text: 'stopped' })
      const first = yield* t.sandbox.run(0)
      first.read()
      yield* kurumi.cancelRun(runIdOf(stopped))
      expect(yield* statusOf(kurumi, stopped.id)).toEqual({
        _tag: 'unanswered',
        runId: runIdOf(stopped),
      })

      const crashed = yield* kurumi.sendMessage({ text: 'crashed', sessionId: stopped.sessionId })
      const second = yield* t.sandbox.run(1)
      second.read()
      second.crash()
      expect((yield* settled(kurumi, crashed.id)).status).toEqual({
        _tag: 'unanswered',
        runId: runIdOf(crashed),
      })
      expect((yield* finishedRun(kurumi, runIdOf(crashed))).status._tag).toBe('failed')

      const next = yield* kurumi.sendMessage({ text: 'next', sessionId: stopped.sessionId })
      const third = yield* t.sandbox.run(2)
      third.read()
      third.answer('ok')
      expect((yield* settled(kurumi, next.id)).status._tag).toBe('answered')
      expect(texts(third)).toEqual(['next'])
    }),
  ))

test('動いている Run を止めると、読まれていない Message は待ちに戻り、読まれた Message は返事なしになる。止めた後に Run は始まらず、次に Message を送ると待ちの Message も古い順に処理される', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const { a, b, c, agent, run } = yield* readingBWithCQueued(kurumi, t.sandbox)

      const stopped = yield* kurumi.cancelRun(run)
      expect(stopped.status).toEqual({ _tag: 'interrupted', by: 'user' })
      expect(stopped.replies).toEqual([
        expect.objectContaining({ text: 'one', requestIds: [a.id] }),
      ])
      expect(yield* interrupted(agent)).toBe(true)
      expect(yield* statusOf(kurumi, b.id)).toEqual({ _tag: 'unanswered', runId: run })
      expect(yield* statusOf(kurumi, c.id)).toEqual({ _tag: 'pending', scheduled: false })
      yield* quiesce
      expect(t.sandbox.runs()).toHaveLength(1)
      expect(yield* kurumi.listRuns).toHaveLength(1)

      const d = yield* kurumi.sendMessage({ text: 'D', sessionId: a.sessionId })
      const next = yield* t.sandbox.run(1)
      next.read(1)
      next.answer('c')
      next.read()
      next.answer('d')
      const [afterC, afterD] = yield* Effect.all([settled(kurumi, c.id), settled(kurumi, d.id)])
      expect(runIdOf(afterC)).toBe(runIdOf(afterD))
      expect(runIdOf(afterC)).not.toBe(run)
      expect(afterC.reply?.requestIds).toEqual([c.id])
      expect(afterD.reply?.requestIds).toEqual([d.id])
      expect([texts(agent), texts(next)]).toEqual([
        ['A', 'B'],
        ['C', 'D'],
      ])
      expect(yield* statusOf(kurumi, b.id)).toEqual({ _tag: 'unanswered', runId: run })
    }),
  ))

test('止める要求を受け付けられない Agent の Run は、すぐ中断して止まり、読まれた Message は返事なしに、読まれていない Message は待ちに戻る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      t.sandbox.interrupts('cannot')
      const { a, b, c, run } = yield* readingBWithCQueued(kurumi, t.sandbox)

      expect((yield* kurumi.cancelRun(run)).status).toEqual({ _tag: 'interrupted', by: 'user' })
      expect(yield* statusOf(kurumi, b.id)).toEqual({ _tag: 'unanswered', runId: run })
      expect(yield* statusOf(kurumi, c.id)).toEqual({ _tag: 'pending', scheduled: false })
      yield* quiesce
      expect(t.sandbox.runs()).toHaveLength(1)

      const d = yield* kurumi.sendMessage({ text: 'D', sessionId: a.sessionId })
      const next = yield* t.sandbox.run(1)
      next.read()
      next.answer('ok')
      yield* settled(kurumi, d.id)
      expect(texts(next)).toEqual(['C', 'D'])
    }),
  ))

test('Agent が止める要求に答えないと、決めた時間の後に Run を中断して止め、止めている最中に受け付けた Message は、止め終わった後の次の Run が処理する', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* hosts(t)
        t.sandbox.interrupts('ignore')
        const a = yield* kurumi.sendMessage({ text: 'A' })
        const agent = yield* t.sandbox.run(0)
        agent.read()
        const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
        expect(b.status).toEqual({ _tag: 'delivered', runId: runIdOf(a) })

        const stopping = yield* Effect.forkChild(kurumi.cancelRun(runIdOf(a)))
        yield* Deferred.await(agent.interrupted)
        const c = yield* kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
        expect(c.status).toEqual({ _tag: 'pending', scheduled: true })
        yield* TestClock.adjust('4999 millis')
        expect(stopping.pollUnsafe()).toBeUndefined()
        expect(t.sandbox.runs()).toHaveLength(1)

        yield* TestClock.adjust('1 millis')
        expect((yield* Fiber.join(stopping)).status).toEqual({ _tag: 'interrupted', by: 'user' })
        const next = yield* t.sandbox.run(1)
        next.read()
        next.answer('ok')
        const [afterB, afterC] = yield* Effect.all([settled(kurumi, b.id), settled(kurumi, c.id)])
        expect(runIdOf(afterB)).toBe(runIdOf(afterC))
        expect(runIdOf(afterB)).not.toBe(runIdOf(a))
        expect(yield* statusOf(kurumi, a.id)).toEqual({ _tag: 'unanswered', runId: runIdOf(a) })
        expect([texts(agent), texts(next)]).toEqual([['A'], ['B', 'C']])
      }),
    { testClock: true },
  ))

test('止めている最中に Message を受け付けてから同じ Run をもう一度止めても、その Message は止め終わった後の次の Run が処理する', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* hosts(t)
        t.sandbox.interrupts('ignore')
        const a = yield* kurumi.sendMessage({ text: 'A' })
        const agent = yield* t.sandbox.run(0)
        agent.read()

        const first = yield* Effect.forkChild(kurumi.cancelRun(runIdOf(a)))
        yield* Deferred.await(agent.interrupted)
        const c = yield* kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
        expect(c.status).toEqual({ _tag: 'pending', scheduled: true })
        const second = yield* Effect.forkChild(kurumi.cancelRun(runIdOf(a)))
        yield* TestClock.adjust('5 seconds')

        expect((yield* Fiber.join(first)).status).toEqual({ _tag: 'interrupted', by: 'user' })
        yield* Fiber.join(second)
        const next = yield* t.sandbox.run(1)
        next.read()
        next.answer('ok')
        const afterC = yield* settled(kurumi, c.id)
        expect(runIdOf(afterC)).not.toBe(runIdOf(a))
      }),
    { testClock: true },
  ))

test('Agent が途中で落ちた Run は失敗になり、読まれていない Message は待ちに、読まれた Message は返事なしになる。Run は自動で始まらず、次の Run が待ちの Message を処理する', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      const { a, b, c, agent, run } = yield* readingBWithCQueued(kurumi, t.sandbox)
      agent.crash()

      expect((yield* finishedRun(kurumi, run)).status._tag).toBe('failed')
      expect(yield* statusOf(kurumi, b.id)).toEqual({ _tag: 'unanswered', runId: run })
      expect(yield* statusOf(kurumi, c.id)).toEqual({ _tag: 'pending', scheduled: false })
      yield* quiesce
      expect(t.sandbox.runs()).toHaveLength(1)

      const d = yield* kurumi.sendMessage({ text: 'D', sessionId: a.sessionId })
      const next = yield* t.sandbox.run(1)
      next.read()
      next.answer('ok')
      const [afterC, afterD] = yield* Effect.all([settled(kurumi, c.id), settled(kurumi, d.id)])
      expect(runIdOf(afterC)).toBe(runIdOf(afterD))
      expect(texts(next)).toEqual(['C', 'D'])
    }),
  ))

test('Run の準備が失敗すると、Run は理由を示して失敗し、渡した Message は待ちに戻り、準備が直った次の Run が処理する', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* hosts(t)
      t.sandbox.failSetup('the agent sandbox could not start')
      const a = yield* kurumi.sendMessage({ text: 'A' })
      const [failed] = yield* until(
        kurumi.listRuns,
        (runs) => runs.length === 1 && runs[0]!.status._tag !== 'running',
      )
      expect(failed!.status).toEqual({
        _tag: 'failed',
        reason: 'the agent sandbox could not start',
      })
      expect(yield* statusOf(kurumi, a.id)).toEqual({ _tag: 'pending', scheduled: false })

      t.sandbox.failSetup(undefined)
      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      const next = yield* t.sandbox.run(1)
      next.read()
      next.answer('ok')
      yield* Effect.all([settled(kurumi, a.id), settled(kurumi, b.id)])
      expect(texts(next)).toEqual(['A', 'B'])
    }),
  ))

for (const restart of ['plain', 'lateWrite', 'removalFails'] as const) {
  const title = {
    plain: '',
    lateWrite: '。残った Agent Sandbox を消すまで待ってから照合する',
    removalFails: '。残った Agent Sandbox を消せなければ、照合せず全部返事なしにする',
  }[restart]
  test(`Host を Run の途中で kill -9 で止めて起こし直すと、読まれていない Message は待ちに、読まれた Message は返事なしになり、Run は始まらない${title}`, () =>
    kurumiTest(
      (t) =>
        Effect.gen(function* () {
          const { kurumi } = yield* hosts(t)
          const a = yield* kurumi.sendMessage({ text: 'A' })
          const first = yield* t.sandbox.run(0)
          first.read()
          const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
          const second = yield* t.open(t.crashImage())
          const c = yield* second.kurumi.sendMessage({ text: 'C', sessionId: a.sessionId })
          const agent = yield* t.sandbox.run(1)
          agent.read(1)
          const image = t.crashImage(second.home)

          const last = yield* Effect.gen(function* () {
            if (restart === 'lateWrite') {
              const hold = t.sandbox.holdClear()
              const starting = yield* Effect.forkChild(t.open(image))
              yield* hold.arrived
              agent.read()
              hold.release()
              return yield* Fiber.join(starting)
            }
            if (restart === 'removalFails') t.sandbox.down()
            const host = yield* t.open(image)
            t.sandbox.down(false)
            return host
          })
          yield* TestClock.adjust('1 hour')
          expect(t.sandbox.runs()).toHaveLength(2)
          expect((yield* statusOf(last.kurumi, a.id))._tag).toBe('unanswered')
          expect((yield* statusOf(last.kurumi, b.id))._tag).toBe('unanswered')
          expect((yield* statusOf(last.kurumi, c.id))._tag).toBe(
            restart === 'plain' ? 'pending' : 'unanswered',
          )

          const d = yield* last.kurumi.sendMessage({ text: 'D', sessionId: a.sessionId })
          const final = yield* t.sandbox.run(2)
          final.read()
          final.answer('ok')
          yield* settled(last.kurumi, d.id)
          expect((yield* statusOf(last.kurumi, c.id))._tag).toBe(
            restart === 'plain' ? 'answered' : 'unanswered',
          )
        }),
      {
        testClock: true,
        expectWarnings: restart === 'removalFails' ? ['could not remove leftover runs'] : [],
      },
    ))
}
