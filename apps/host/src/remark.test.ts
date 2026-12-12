import { expect, test } from 'bun:test'

import { Clock, Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { runTagHeader } from './internal-api.ts'
import type { Kurumi } from './kurumi.ts'
import { finishedRun, kurumiTest, runIdOf, settled, until } from './testing/kurumi.ts'

const conversation = (kurumi: Kurumi['Service'], sessionId: string) =>
  Effect.map(kurumi.getSession(sessionId), (d) => d.messages.map((m) => [m._tag, m.text]))

test('Agent の Remark は、名札の Run とその Session に記録の順で入り、Request を返事済みにせず、別の Session には出ない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const other = yield* kurumi.sendMessage({ text: 'elsewhere' })
      const otherAgent = yield* t.sandbox.run(0)
      const a = yield* kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(1)
      agent.read()

      const sent = yield* agent.remark('started on A')
      expect(sent.status).toBe(201)
      const remark = JSON.parse(sent.body)
      expect(remark).toEqual({
        _tag: 'remark',
        id: expect.any(String),
        runId: runIdOf(a),
        createdAt: expect.any(Number),
        text: 'started on A',
      })
      expect((yield* kurumi.getRequest(a.id)).status).toEqual({
        _tag: 'delivered',
        runId: runIdOf(a),
      })

      const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      expect((yield* agent.remark('half way')).status).toBe(201)
      agent.read()
      agent.answer('done')
      yield* settled(kurumi, b.id)
      const run = yield* finishedRun(kurumi, runIdOf(a))
      expect(run.remarks.map((r) => r.text)).toEqual(['started on A', 'half way'])
      expect(run.remarks[0]).toEqual(remark)

      const { messages } = yield* kurumi.getSession(a.sessionId)
      expect(messages.map((m) => [m._tag, m.text])).toEqual([
        ['request', 'A'],
        ['remark', 'started on A'],
        ['request', 'B'],
        ['remark', 'half way'],
        ['reply', 'done'],
      ])
      const reply = messages.at(-1)!
      expect(reply._tag === 'reply' && reply.requestIds).toEqual([a.id, b.id])

      otherAgent.read()
      otherAgent.answer('ok')
      yield* finishedRun(kurumi, runIdOf(other))
      expect((yield* kurumi.getSession(other.sessionId)).messages.map((m) => m._tag)).toEqual([
        'request',
        'reply',
      ])
    }),
  ))

test('Occurrence の Run の Agent も Remark を出せるが、Schedule は変えられない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        const schedule = yield* kurumi.addSchedule(
          {
            name: 'morning',
            prompt: 'check the inbox',
            rule: {
              kind: 'once',
              at: new Date((yield* Clock.currentTimeMillis) + 1_000).toISOString(),
            },
          },
          undefined,
        )
        yield* TestClock.adjust(2_000)
        const agent = yield* t.sandbox.run(0)
        agent.read()
        expect((yield* agent.remark('3 new mails so far')).status).toBe(201)
        const api = (yield* agent.setup).internalApi
        const removal = yield* Effect.promise(() =>
          fetch(`${api.url}/api/schedules/${schedule.id}`, {
            method: 'DELETE',
            headers: { [runTagHeader]: api.tag },
          }),
        )
        expect(removal.status).toBe(403)
        agent.answer('done')
        const [run] = yield* until(kurumi.listRuns, (runs) =>
          runs.every((r) => r.status._tag !== 'running'),
        )
        expect(run!.remarks.map((r) => r.text)).toEqual(['3 new mails so far'])
        expect(yield* conversation(kurumi, run!.sessionId)).toEqual([
          ['request', 'check the inbox'],
          ['remark', '3 new mails so far'],
          ['reply', 'done'],
        ])
        expect((yield* kurumi.getSchedule(schedule.id, undefined)).schedule.id).toBe(schedule.id)
      }),
    { testClock: true },
  ))

test('止めている最中の Remark も記録され、止めた Run と落ちた Run の Remark は残る', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        t.sandbox.interrupts('ignore')
        const a = yield* kurumi.sendMessage({ text: 'A' })
        const agent = yield* t.sandbox.run(0)
        agent.read()
        const stopping = yield* Effect.forkChild(kurumi.cancelRun(runIdOf(a)))
        yield* Deferred.await(agent.interrupted)
        expect((yield* agent.remark('stopping here')).status).toBe(201)
        yield* TestClock.adjust('5 seconds')
        const stopped = yield* Fiber.join(stopping)
        expect(stopped.status).toEqual({ _tag: 'interrupted', by: 'user' })
        expect(stopped.remarks.map((r) => r.text)).toEqual(['stopping here'])

        t.sandbox.interrupts('answer')
        const b = yield* kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
        const next = yield* t.sandbox.run(1)
        next.read()
        expect((yield* next.remark('before the crash')).status).toBe(201)
        next.crash()
        const crashed = yield* finishedRun(kurumi, runIdOf(b))
        expect(crashed.status._tag).toBe('failed')
        expect(crashed.remarks.map((r) => r.text)).toEqual(['before the crash'])
        expect(yield* conversation(kurumi, a.sessionId)).toEqual([
          ['request', 'A'],
          ['remark', 'stopping here'],
          ['request', 'B'],
          ['remark', 'before the crash'],
        ])
        expect((yield* agent.remark('too late')).status).toBe(403)
      }),
    { testClock: true },
  ))

test('Host を起こし直しても Remark は同じ順で残り、Session を消すと Remark も消える', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const host = yield* t.open()
      const a = yield* host.kurumi.sendMessage({ text: 'A' })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      yield* agent.remark('first')
      const b = yield* host.kurumi.sendMessage({ text: 'B', sessionId: a.sessionId })
      yield* agent.remark('second')
      agent.read()
      agent.answer('done')
      yield* settled(host.kurumi, b.id)
      yield* finishedRun(host.kurumi, runIdOf(a))
      const before = yield* conversation(host.kurumi, a.sessionId)
      expect(before).toEqual([
        ['request', 'A'],
        ['remark', 'first'],
        ['request', 'B'],
        ['remark', 'second'],
        ['reply', 'done'],
      ])
      yield* host.stop

      const { kurumi } = yield* t.open()
      expect(yield* conversation(kurumi, a.sessionId)).toEqual(before)
      expect((yield* kurumi.getRun(runIdOf(a))).remarks.map((r) => r.text)).toEqual([
        'first',
        'second',
      ])
      yield* kurumi.removeSession(a.sessionId)
      expect(yield* kurumi.listRuns).toEqual([])
      expect(yield* Effect.flip(kurumi.getRun(runIdOf(a)))).toMatchObject({ _tag: 'RunNotFound' })
    }),
  ))
