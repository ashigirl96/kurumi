import { describe, expect, test } from 'bun:test'

import { Deferred, Effect, Fiber } from 'effect'

import { makeKeyedLock } from './keyed-lock.ts'

describe('鍵ごとの排他', () => {
  test('同じ鍵は 1 本ずつ、始めた順に流れ、違う鍵は互いを待たない', async () => {
    const locks = makeKeyedLock()
    const events: string[] = []
    const job = (key: string, name: string) =>
      locks.withLock(
        key,
        Effect.gen(function* () {
          events.push(`${name} start`)
          yield* Effect.sleep('20 millis')
          events.push(`${name} end`)
        }),
      )
    await Effect.runPromise(
      Effect.all([job('a', 'a1'), job('a', 'a2'), job('a', 'a3')], { concurrency: 'unbounded' }),
    )
    expect(events).toEqual(['a1 start', 'a1 end', 'a2 start', 'a2 end', 'a3 start', 'a3 end'])

    const opened = Effect.runSync(Deferred.make<void>())
    await Effect.runPromise(
      Effect.all(
        [
          locks.withLock('a', Deferred.await(opened)),
          locks.withLock('b', Deferred.succeed(opened, undefined)),
        ],
        { concurrency: 'unbounded' },
      ).pipe(Effect.timeout('1 second')),
    )
  })

  test('使い終わった鍵は、成功でも失敗でも割り込みでも表から消え、待つ人が重なっても項目は 1 つである', async () => {
    const locks = makeKeyedLock()
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* locks.withLock('a', Effect.void)
        expect(locks.size()).toBe(0)
        yield* locks.withLock('a', Effect.fail('boom')).pipe(Effect.ignore)
        expect(locks.size()).toBe(0)

        const release = yield* Deferred.make<void>()
        const holding = yield* Effect.forkChild(locks.withLock('a', Deferred.await(release)))
        const waiting = yield* Effect.forkChild(locks.withLock('a', Effect.void))
        const interrupted = yield* Effect.forkChild(locks.withLock('a', Effect.void))
        yield* Effect.sleep('20 millis')
        expect(locks.size()).toBe(1)

        yield* Fiber.interrupt(interrupted)
        expect(locks.size()).toBe(1)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        yield* Fiber.join(waiting)
        expect(locks.size()).toBe(0)

        yield* locks.withLock('a', Effect.void)
        expect(locks.size()).toBe(0)
      }),
    )
  })
})
