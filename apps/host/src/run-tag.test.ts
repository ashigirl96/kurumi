import { expect, test } from 'bun:test'

import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { runTagHeader } from './internal-api.ts'
import type { FakeRun } from './testing/fake-sandbox.ts'
import { finishedRun, kurumiTest, runIdOf, until } from './testing/kurumi.ts'

const call = (run: FakeRun, method: string, path: string, tag?: string) =>
  Effect.gen(function* () {
    const api = (yield* run.setup).internalApi
    const response = yield* Effect.promise(() =>
      fetch(`${api.url}${path}`, {
        method,
        headers: { [runTagHeader]: tag ?? api.tag, 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      }),
    )
    return response.status
  })

const unknownSchedule = `/api/schedules/${crypto.randomUUID()}`

test('Message の Run の名札は、Run が動いている間は読めて、守りを越える書き込みもでき、Run が終わると外れる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const sent = yield* kurumi.sendMessage({ text: 'hi' })
      const agent = yield* t.sandbox.run(0)
      expect(yield* call(agent, 'GET', '/api/schedules')).toBe(200)
      expect(yield* call(agent, 'DELETE', unknownSchedule)).toBe(404)

      agent.read()
      agent.answer('ok')
      yield* finishedRun(kurumi, runIdOf(sent))
      expect(yield* call(agent, 'GET', '/api/schedules')).toBe(403)
    }),
  ))

test('Schedule が始めた Run の名札は、読めるが書き込みは 403 で、Run が終わると外れる', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        yield* kurumi.addSchedule(
          {
            name: 'once',
            prompt: 'p',
            rule: { kind: 'once', at: new Date(Date.now() + 1_000).toISOString() },
          },
          undefined,
        )
        yield* TestClock.adjust(2_000)
        const agent = yield* t.sandbox.run(0)
        expect(yield* call(agent, 'GET', '/api/schedules')).toBe(200)
        expect(yield* call(agent, 'POST', '/api/schedules')).toBe(403)
        expect(yield* call(agent, 'DELETE', unknownSchedule)).toBe(403)

        agent.read()
        agent.answer('ok')
        yield* until(kurumi.listRuns, (runs) => runs.every((r) => r.status._tag !== 'running'))
        expect(yield* call(agent, 'GET', '/api/schedules')).toBe(403)
      }),
    { testClock: true },
  ))

test('取り消された Run の名札も外れ、名札が無い・知らない名札の要求は 403 になる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const sent = yield* kurumi.sendMessage({ text: 'hi' })
      const agent = yield* t.sandbox.run(0)
      expect(yield* call(agent, 'GET', '/api/schedules', 'unknown')).toBe(403)
      const api = (yield* agent.setup).internalApi
      expect((yield* Effect.promise(() => fetch(`${api.url}/api/schedules`))).status).toBe(403)

      yield* kurumi.cancelRun(runIdOf(sent))
      yield* finishedRun(kurumi, runIdOf(sent))
      expect(yield* call(agent, 'GET', '/api/schedules')).toBe(403)
    }),
  ))
