import { expect, test } from 'bun:test'

import { makeFailureLog } from './schedules.ts'

test('a failure is reported once per Schedule and message until that Schedule succeeds', () => {
  const log = makeFailureLog()
  expect([
    log.shouldReport('a', 'disk full'),
    log.shouldReport('a', 'disk full'),
    log.shouldReport('b', 'disk full'),
    log.shouldReport('a', 'locked'),
    log.shouldReport('a', 'locked'),
  ]).toEqual([true, false, true, true, false])
  log.succeeded('a')
  expect([
    log.shouldReport('a', 'locked'),
    log.shouldReport('a', 'locked'),
    log.shouldReport('b', 'disk full'),
  ]).toEqual([true, false, false])
})
