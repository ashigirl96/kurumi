import { describe, expect, test } from 'bun:test'

import { Cause, Effect, Logger } from 'effect'

import { logFailureOnChange } from './failure-log.ts'

type Outcome = 'ok' | 'disk I/O error' | 'database is locked'

// 本物の見回りと同じく、失敗のたびに同じ場所で新しいエラーを作る。
const sweep = (outcome: Outcome) =>
  outcome === 'ok' ? Effect.succeed('swept') : Effect.fail(new Error(outcome))

const run = (outcomes: readonly Outcome[]) => {
  const logged: string[] = []
  const capture = Logger.make(({ message, cause }) => {
    logged.push(`${String(message)}\n${Cause.pretty(cause)}`)
  })
  const quiet = logFailureOnChange('access check failed')
  const results = Effect.runSync(
    Effect.forEach(outcomes, (outcome) => quiet(Effect.suspend(() => sweep(outcome)))).pipe(
      Effect.provide(Logger.layer([capture])),
    ),
  )
  return { logged, results }
}

describe('見回りの失敗の記録', () => {
  test('同じ失敗が続く間は、最初の 1 回だけを書く', () => {
    const { logged } = run(['disk I/O error', 'disk I/O error', 'disk I/O error'])
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain('access check failed')
    expect(logged[0]).toContain('disk I/O error')
  })

  test('違う失敗に変わったら書き、戻った後にまた同じ失敗が出たら書く', () => {
    const { logged, results } = run([
      'disk I/O error',
      'database is locked',
      'ok',
      'ok',
      'database is locked',
    ])
    expect(logged.map((line) => line.match(/disk I\/O error|database is locked/)?.[0])).toEqual([
      'disk I/O error',
      'database is locked',
      'database is locked',
    ])
    expect(results.filter((result) => result === 'swept')).toHaveLength(2)
  })
})
