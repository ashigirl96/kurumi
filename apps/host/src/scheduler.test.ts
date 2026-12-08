import { describe, expect, test } from 'bun:test'

import type { ScheduleRule } from '@kurumi/host-api'

import { decide, makeFailureLog, occurrenceInput } from './scheduler.ts'

const at = (time: string) => Date.parse(time)
const minute = 60_000
const hour = 3_600_000

const daily: ScheduleRule = { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' }
const everyMinute: ScheduleRule = { kind: 'cron', expression: '* * * * *', timeZone: 'UTC' }

const schedule = (rule: ScheduleRule, since: string, maxLatenessMs = hour, paused = false) => ({
  rule,
  since: at(since),
  maxLatenessMs,
  paused,
})

const none = () => false

describe('what a Schedule does at the wake', () => {
  const nine = '2026-12-07T09:00:00Z'
  const cases: readonly [
    string,
    ReturnType<typeof schedule>,
    string,
    {
      recorded?: (at: number) => boolean
      previousRunning?: boolean
    },
    ReturnType<typeof decide>,
  ][] = [
    [
      'starts the time that has just come',
      schedule(daily, '2026-12-06T12:00:00Z'),
      '2026-12-07T09:00:00Z',
      {},
      { _tag: 'start', scheduledAt: at(nine) },
    ],
    [
      'starts a time that is exactly at the lateness limit',
      schedule(daily, '2026-12-06T12:00:00Z', 30 * minute),
      '2026-12-07T09:30:00Z',
      {},
      { _tag: 'start', scheduledAt: at(nine) },
    ],
    [
      'skips a time that is 1 ms past the lateness limit as late',
      schedule(daily, '2026-12-06T12:00:00Z', 30 * minute),
      '2026-12-07T09:30:00.001Z',
      {},
      { _tag: 'skip', scheduledAt: at(nine), reason: 'late' },
    ],
    [
      'skips a time whose previous Occurrence Run is still running',
      schedule(daily, '2026-12-06T12:00:00Z'),
      '2026-12-07T09:10:00Z',
      { previousRunning: true },
      { _tag: 'skip', scheduledAt: at(nine), reason: 'previousRunning' },
    ],
    [
      'reports lateness before the running Run when both apply',
      schedule(daily, '2026-12-06T12:00:00Z', 5 * minute),
      '2026-12-07T09:10:00Z',
      { previousRunning: true },
      { _tag: 'skip', scheduledAt: at(nine), reason: 'late' },
    ],
    [
      'does nothing when the time already has an Occurrence',
      schedule(daily, '2026-12-06T12:00:00Z'),
      '2026-12-07T09:10:00Z',
      { recorded: (t) => t === at(nine) },
      { _tag: 'idle' },
    ],
    [
      'does nothing for a recorded time even when it would now be late',
      schedule(daily, '2026-12-06T12:00:00Z', minute),
      '2026-12-07T11:00:00Z',
      { recorded: (t) => t === at(nine) },
      { _tag: 'idle' },
    ],
    [
      'does nothing while no time has come since the start point',
      schedule(daily, '2026-12-07T09:00:01Z'),
      '2026-12-07T12:00:00Z',
      {},
      { _tag: 'idle' },
    ],
    [
      'does not run a time at the start point itself',
      schedule(daily, nine),
      '2026-12-07T09:05:00Z',
      {},
      { _tag: 'idle' },
    ],
    [
      'starts the first time after the start point',
      schedule(daily, '2026-12-07T08:59:59.999Z'),
      '2026-12-07T09:00:00Z',
      {},
      { _tag: 'start', scheduledAt: at(nine) },
    ],
    [
      'does nothing while paused, even for a time that has come',
      schedule(daily, '2026-12-06T12:00:00Z', hour, true),
      '2026-12-07T09:00:00Z',
      {},
      { _tag: 'idle' },
    ],
    [
      'handles only the latest of many missed times of an every-minute Schedule',
      schedule(everyMinute, '2026-12-07T08:00:00Z', 5 * minute),
      '2026-12-07T09:00:30Z',
      {},
      { _tag: 'start', scheduledAt: at('2026-12-07T09:00:00Z') },
    ],
    [
      'skips the latest of many missed times as late and does not look at the older ones',
      schedule(everyMinute, '2026-12-07T08:00:00Z', 10_000),
      '2026-12-07T09:10:30Z',
      { recorded: (t) => t === at('2026-12-07T09:00:00Z') },
      { _tag: 'skip', scheduledAt: at('2026-12-07T09:10:00Z'), reason: 'late' },
    ],
    [
      'starts a once Schedule at its time',
      schedule({ kind: 'once', at: '2026-12-07T09:00:00Z' }, '2026-12-07T08:00:00Z', 24 * hour),
      '2026-12-07T09:00:00Z',
      {},
      { _tag: 'start', scheduledAt: at(nine) },
    ],
    [
      'does nothing for a once Schedule that has its Occurrence',
      schedule({ kind: 'once', at: '2026-12-07T09:00:00Z' }, '2026-12-07T08:00:00Z', 24 * hour),
      '2026-12-07T10:00:00Z',
      { recorded: () => true },
      { _tag: 'idle' },
    ],
    [
      'does nothing for a once Schedule whose time was before it was added',
      schedule({ kind: 'once', at: '2026-12-07T09:00:00Z' }, '2026-12-07T09:30:00Z', 24 * hour),
      '2026-12-07T10:00:00Z',
      {},
      { _tag: 'idle' },
    ],
  ]
  test.each(cases)('%s', (_, s, now, { recorded = none, previousRunning = false }, expected) => {
    expect(decide(s, at(now), recorded, previousRunning)).toEqual(expected)
  })
})

describe('the input handed to the Agent', () => {
  const base = { id: 'abc123', name: 'morning check', prompt: 'summarize the inbox' }
  const scheduledAt = at('2026-12-07T09:00:00Z')

  test('writes the scheduled time in the time zone of a cron rule, not the Host zone', () => {
    const input = occurrenceInput(
      { ...base, rule: { kind: 'cron', expression: '0 18 * * *', timeZone: 'Asia/Tokyo' } },
      scheduledAt,
      'America/New_York',
    )
    expect(input).toBe(
      'This request comes from the schedule "morning check" (id abc123), scheduled for 2026-12-07T18:00:00+09:00.\n\nsummarize the inbox',
    )
  })

  test('writes the scheduled time of a once rule in the Host zone, which the rule does not have', () => {
    const input = occurrenceInput(
      { ...base, rule: { kind: 'once', at: '2026-12-07T09:00:00Z' } },
      scheduledAt,
      'America/New_York',
    )
    expect(input).toContain('scheduled for 2026-12-07T04:00:00-05:00.')
    expect(input.endsWith('\n\nsummarize the inbox')).toBe(true)
  })
})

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
