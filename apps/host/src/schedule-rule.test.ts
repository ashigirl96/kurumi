import { describe, expect, test } from 'bun:test'

import type { ScheduleRule, ScheduleRuleInput } from '@kurumi/host-api'

import { defaultMaxLatenessMs, latestDue, nextTimes, validateRule } from './schedule-rule.ts'

const tokyo = 'Asia/Tokyo'
const newYork = 'America/New_York'
const now = Date.parse('2026-12-04T00:00:00Z')
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString())
const at = (time: string) => Date.parse(time)

const rule = (input: ScheduleRuleInput, zone = tokyo): ScheduleRule => {
  const result = validateRule(input, now, zone)
  if (!result.ok) throw new Error(result.reason)
  return result.rule
}

const cron = (expression: string, zone = tokyo) => rule({ kind: 'cron', expression }, zone)

const series = (r: ScheduleRule, after: string, count: number) =>
  nextTimes(r, at(after), count).map((t) => new Date(t).toISOString().slice(0, 16))

describe('the next times of a cron rule', () => {
  const cases: readonly [string, string, string, string][] = [
    ['every minute', '* * * * *', '2026-12-04T00:00:00Z', '2026-12-04T00:01:00.000Z'],
    [
      'daily at 9 JST is the same day when before 9',
      '0 9 * * *',
      '2026-12-03T23:59:59Z',
      '2026-12-04T00:00:00.000Z',
    ],
    ['strictly after the instant', '0 9 * * *', '2026-12-04T00:00:00Z', '2026-12-05T00:00:00.000Z'],
    ['month end (L)', '0 9 L * *', '2026-02-15T00:00:00Z', '2026-02-28T00:00:00.000Z'],
    [
      'month end of a leap February',
      '0 9 L * *',
      '2028-02-15T00:00:00Z',
      '2028-02-29T00:00:00.000Z',
    ],
    ['last Friday (5#L)', '0 9 * * 5#L', '2026-12-04T00:00:00Z', '2026-12-25T00:00:00.000Z'],
    ['second Tuesday (2#2)', '0 9 * * 2#2', '2026-12-04T00:00:00Z', '2026-12-08T00:00:00.000Z'],
    [
      'second Tuesday rolls to next month',
      '0 9 * * 2#2',
      '2026-12-08T00:00:00Z',
      '2027-01-12T00:00:00.000Z',
    ],
    [
      'the weekday nearest the 15th (15W) moves off a Saturday',
      '0 9 15W * *',
      '2026-08-01T00:00:00Z',
      '2026-08-14T00:00:00.000Z',
    ],
    [
      'weekdays skip the weekend',
      '0 9 * * 1-5',
      '2026-12-04T00:00:00Z',
      '2026-12-07T00:00:00.000Z',
    ],
    ['every 15 minutes', '*/15 * * * *', '2026-12-04T00:07:00Z', '2026-12-04T00:15:00.000Z'],
  ]
  for (const [name, expression, after, expected] of cases)
    test(name, () => expect(iso(nextTimes(cron(expression), at(after), 1)[0])).toBe(expected))

  test('the time zone of the rule decides the wall clock', () => {
    expect(iso(nextTimes(cron('0 9 * * *', newYork), now, 1)[0])).toBe('2026-12-04T14:00:00.000Z')
  })

  test('a time that does not exist moves later, and one that happens twice runs at the earlier', () => {
    expect(series(cron('30 2 * * *', newYork), '2026-03-07T00:00:00Z', 3)).toEqual([
      '2026-03-07T07:30',
      '2026-03-08T07:00',
      '2026-03-09T06:30',
    ])
    expect(series(cron('30 1 * * *', newYork), '2026-10-31T00:00:00Z', 3)).toEqual([
      '2026-10-31T05:30',
      '2026-11-01T05:30',
      '2026-11-02T06:30',
    ])
  })
})

describe('the next times of a once rule', () => {
  const once = rule({ kind: 'once', at: '2026-12-05T09:00:00+09:00' })

  test('it fires once and then never again', () => {
    expect(nextTimes(once, now, 3).map(iso)).toEqual(['2026-12-05T00:00:00.000Z'])
    expect(nextTimes(once, at('2026-12-05T00:00:00Z'), 3)).toEqual([])
  })

  test('a cron rule gives as many as asked', () => {
    expect(nextTimes(cron('0 9 * * *'), now, 3).map(iso)).toEqual([
      '2026-12-05T00:00:00.000Z',
      '2026-12-06T00:00:00.000Z',
      '2026-12-07T00:00:00.000Z',
    ])
  })
})

type EveryInput = Extract<ScheduleRuleInput, { kind: 'every' }>

const everyDays = (days: number): EveryInput => ({
  kind: 'every',
  every: { days },
  at: '09:00',
  anchor: '2026-12-05',
})
const everyWeeks = (weeks: number): EveryInput => ({
  kind: 'every',
  every: { weeks },
  at: '09:00',
  anchor: '2026-12-07',
})

describe('the next times of an every rule', () => {
  test('every other Monday runs only on Mondays two weeks apart from the anchor week', () => {
    expect(series(rule(everyWeeks(2)), '2026-12-04T00:00:00Z', 3)).toEqual([
      '2026-12-07T00:00',
      '2026-12-21T00:00',
      '2027-01-04T00:00',
    ])
  })

  test('the series depends on the anchor only, wherever the search starts', () => {
    const r = rule(everyWeeks(2))
    expect(series(r, '2027-02-28T00:00:00Z', 2)).toEqual(['2027-03-01T00:00', '2027-03-15T00:00'])
    expect(series(r, '2027-03-02T00:00:00Z', 1)).toEqual(['2027-03-15T00:00'])
  })

  test('weeks default to the weekday of the anchor', () => {
    expect(
      series(rule({ ...everyWeeks(2), anchor: '2026-12-09' }), '2026-12-04T00:00:00Z', 2),
    ).toEqual(['2026-12-09T00:00', '2026-12-23T00:00'])
  })

  test('several weekdays keep to the weeks of the anchor and skip days before the anchor', () => {
    const r = rule({ ...everyWeeks(2), anchor: '2026-12-09', weekdays: [3, 1] })
    expect(series(r, '2026-12-04T00:00:00Z', 4)).toEqual([
      '2026-12-09T00:00',
      '2026-12-21T00:00',
      '2026-12-23T00:00',
      '2027-01-04T00:00',
    ])
  })

  test('every 3 days counts calendar days across a month end', () => {
    expect(
      series(rule({ ...everyDays(3), anchor: '2026-01-30' }), '2026-02-20T00:00:00Z', 4),
    ).toEqual(['2026-02-23T00:00', '2026-02-26T00:00', '2026-03-01T00:00', '2026-03-04T00:00'])
  })

  test('the first run is the anchor day, even when it is in the future', () => {
    expect(
      series(rule({ ...everyDays(3), anchor: '2026-12-20' }), '2026-12-04T00:00:00Z', 2),
    ).toEqual(['2026-12-20T00:00', '2026-12-23T00:00'])
    expect(
      series(rule({ ...everyDays(1), anchor: '2040-01-01' }), '2026-12-04T00:00:00Z', 2),
    ).toEqual(['2040-01-01T00:00', '2040-01-02T00:00'])
  })

  test('a run today is still ahead when the time has not come yet, and gone when it has', () => {
    const r = rule({ ...everyDays(1), anchor: '2026-12-01' })
    expect(series(r, '2026-12-03T23:59:59Z', 1)).toEqual(['2026-12-04T00:00'])
    expect(series(r, '2026-12-04T00:00:00Z', 1)).toEqual(['2026-12-05T00:00'])
  })

  test('the time zone of the rule decides the wall clock and the anchor day', () => {
    expect(series(rule(everyDays(1), newYork), '2026-12-04T00:00:00Z', 2)).toEqual([
      '2026-12-05T14:00',
      '2026-12-06T14:00',
    ])
  })

  test('a time that does not exist moves later and the day still runs once', () => {
    const r = rule({ ...everyDays(1), at: '02:30', anchor: '2026-03-07' }, newYork)
    expect(series(r, '2026-03-07T00:00:00Z', 4)).toEqual([
      '2026-03-07T07:30',
      '2026-03-08T07:30',
      '2026-03-09T06:30',
      '2026-03-10T06:30',
    ])
  })

  test('a time that happens twice runs once, at the earlier one', () => {
    const r = rule({ ...everyDays(1), at: '01:30', anchor: '2026-10-31' }, newYork)
    expect(series(r, '2026-10-31T00:00:00Z', 3)).toEqual([
      '2026-10-31T05:30',
      '2026-11-01T05:30',
      '2026-11-02T06:30',
    ])
  })

  test('the largest step still finds the next run', () => {
    expect(series(rule(everyWeeks(366)), '2026-12-08T00:00:00Z', 1)).toEqual(['2033-12-12T00:00'])
  })
})

const latest = (r: ScheduleRule, since: string, current: string) =>
  iso(latestDue(r, at(since), at(current)))

describe('the latest due time', () => {
  test('a cron rule gives the newest time and skips the older ones', () => {
    expect(latest(cron('0 9 * * *'), '2026-12-01T00:00:00Z', '2026-12-04T03:00:00Z')).toBe(
      '2026-12-04T00:00:00.000Z',
    )
    expect(latest(cron('* * * * *'), '2026-12-01T00:00:00Z', '2026-12-04T00:00:30Z')).toBe(
      '2026-12-04T00:00:00.000Z',
    )
    expect(latest(cron('0 9 L * *'), '2026-01-01T00:00:00Z', '2026-03-15T00:00:00Z')).toBe(
      '2026-02-28T00:00:00.000Z',
    )
    expect(latest(cron('0 9 29 2 *'), '2020-01-01T00:00:00Z', '2026-12-04T00:00:00Z')).toBe(
      '2024-02-29T00:00:00.000Z',
    )
  })

  test('a time equal to now counts, and a time equal to since does not', () => {
    const daily = cron('0 9 * * *')
    expect(latest(daily, '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z')).toBe(
      '2026-12-04T00:00:00.000Z',
    )
    expect(latest(daily, '2026-12-03T00:00:00Z', '2026-12-03T23:59:59.999Z')).toBeUndefined()
    expect(latest(daily, '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z')).toBeUndefined()
    const once = rule({ kind: 'once', at: '2026-12-05T09:00:00+09:00' })
    expect(latest(once, '2026-12-04T00:00:00Z', '2026-12-05T00:00:00Z')).toBe(
      '2026-12-05T00:00:00.000Z',
    )
    expect(latest(once, '2026-12-04T00:00:00Z', '2026-12-04T23:59:59.999Z')).toBeUndefined()
    expect(latest(once, '2026-12-05T00:00:00Z', '2026-12-06T00:00:00Z')).toBeUndefined()
    const every = rule({ ...everyDays(1), anchor: '2026-12-01' })
    expect(latest(every, '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z')).toBe(
      '2026-12-04T00:00:00.000Z',
    )
    expect(latest(every, '2026-12-03T00:00:00Z', '2026-12-03T23:59:59.999Z')).toBeUndefined()
    expect(latest(every, '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z')).toBeUndefined()
  })

  test('nothing is due before the first time after since', () => {
    expect(
      latest(cron('0 9 * * *'), '2026-12-04T00:00:01Z', '2026-12-04T08:00:00Z'),
    ).toBeUndefined()
    expect(
      latest(cron('0 9 L * *'), '2026-12-01T00:00:00Z', '2026-12-04T00:00:00Z'),
    ).toBeUndefined()
  })

  test('an every rule gives the newest run and skips the older ones', () => {
    const threeDays = rule({ ...everyDays(3), anchor: '2026-01-30' })
    expect(latest(threeDays, '2026-02-01T00:00:00Z', '2026-03-05T00:00:00Z')).toBe(
      '2026-03-04T00:00:00.000Z',
    )
    const biweekly = rule({ ...everyWeeks(2), weekdays: [3, 1] })
    expect(latest(biweekly, '2026-12-01T00:00:00Z', '2027-01-03T00:00:00Z')).toBe(
      '2026-12-23T00:00:00.000Z',
    )
    expect(latest(biweekly, '2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z')).toBe(
      '2026-12-09T00:00:00.000Z',
    )
  })

  test('an every rule never gives a day before its anchor', () => {
    const future = rule({ ...everyDays(3), anchor: '2026-12-20' })
    expect(latest(future, '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z')).toBeUndefined()
    expect(latest(future, '2026-12-01T00:00:00Z', '2026-12-21T00:00:00Z')).toBe(
      '2026-12-20T00:00:00.000Z',
    )
  })

  test('an every rule with the largest step is found from a long way back', () => {
    expect(latest(rule(everyWeeks(366)), '2026-12-08T00:00:00Z', '2035-01-01T00:00:00Z')).toBe(
      '2033-12-12T00:00:00.000Z',
    )
  })

  test('an every rule keeps to the wall clock across a time change', () => {
    const gap = rule({ ...everyDays(1), at: '02:30', anchor: '2026-03-07' }, newYork)
    expect(latest(gap, '2026-03-07T00:00:00Z', '2026-03-08T12:00:00Z')).toBe(
      '2026-03-08T07:30:00.000Z',
    )
    const overlap = rule({ ...everyDays(1), at: '01:30', anchor: '2026-10-31' }, newYork)
    expect(latest(overlap, '2026-10-31T00:00:00Z', '2026-11-01T12:00:00Z')).toBe(
      '2026-11-01T05:30:00.000Z',
    )
  })
})

describe('the default maximum lateness', () => {
  test('is 24 hours for a once rule and 1 hour for a repeating rule', () => {
    expect(defaultMaxLatenessMs(rule({ kind: 'once', at: '2026-12-05T09:00:00+09:00' }))).toBe(
      24 * 3_600_000,
    )
    expect(defaultMaxLatenessMs(cron('0 9 * * *'))).toBe(3_600_000)
    expect(defaultMaxLatenessMs(rule(everyDays(2)))).toBe(3_600_000)
  })
})

describe('validateRule', () => {
  const refused: readonly [string, ScheduleRuleInput][] = [
    ['a six-field expression with seconds', { kind: 'cron', expression: '0 0 9 * * *' }],
    ['a seven-field expression with a year', { kind: 'cron', expression: '0 0 9 * * * 2027' }],
    ['a macro', { kind: 'cron', expression: '@daily' }],
    ['a four-field expression', { kind: 'cron', expression: '0 9 * *' }],
    ['both a day of month and a day of week', { kind: 'cron', expression: '0 9 1 * 1' }],
    ['a step in the day-of-month field', { kind: 'cron', expression: '0 9 */2 * *' }],
    ['a step in a ranged day-of-month field', { kind: 'cron', expression: '0 9 1-31/3 * *' }],
    ['a minute step that does not divide 60', { kind: 'cron', expression: '*/7 * * * *' }],
    ['an hour step that does not divide 24', { kind: 'cron', expression: '0 */5 * * *' }],
    ['an expression that never occurs again', { kind: 'cron', expression: '0 0 30 2 *' }],
    ['garbage', { kind: 'cron', expression: 'not a cron' }],
    [
      'a cron time zone that does not exist',
      { kind: 'cron', expression: '0 9 * * *', timeZone: 'Mars/Base' },
    ],
    ['a once without an offset', { kind: 'once', at: '2026-12-05T09:00:00' }],
    ['a once in the past', { kind: 'once', at: '2026-12-03T09:00:00+09:00' }],
    ['a once exactly now', { kind: 'once', at: '2026-12-04T00:00:00Z' }],
    ['a once that is not a date', { kind: 'once', at: 'tomorrow' }],
    ['an every rule with neither days nor weeks', { ...everyDays(3), every: {} }],
    ['an every rule with both days and weeks', { ...everyDays(3), every: { days: 3, weeks: 2 } }],
    ['every 0 days', everyDays(0)],
    ['every 367 days', everyDays(367)],
    ['every 1.5 days', everyDays(1.5)],
    ['every 0 weeks', everyWeeks(0)],
    ['every 367 weeks', everyWeeks(367)],
    ['an anchor that is not a date', { ...everyDays(3), anchor: 'next monday' }],
    ['an anchor that does not exist', { ...everyDays(3), anchor: '2026-02-30' }],
    ['an anchor with a time', { ...everyDays(3), anchor: '2026-12-05T09:00' }],
    ['an at that is not HH:MM', { ...everyDays(3), at: '9:00' }],
    ['an at past 23:59', { ...everyDays(3), at: '24:00' }],
    ['weekdays with days', { ...everyDays(3), weekdays: [1] }],
    ['weekdays out of range', { ...everyWeeks(2), weekdays: [7] }],
    ['empty weekdays', { ...everyWeeks(2), weekdays: [] }],
    ['weekdays that are not integers', { ...everyWeeks(2), weekdays: [1.5] }],
    ['an every time zone that does not exist', { ...everyDays(3), timeZone: 'Mars/Base' }],
  ]
  for (const [name, input] of refused)
    test(`refuses ${name}, with a reason`, () => {
      const result = validateRule(input, now, tokyo)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).not.toBe('')
    })

  test('accepts the shapes it should', () => {
    for (const expression of [
      '* * * * *',
      '*/15 * * * *',
      '0 */6 * * *',
      '0 9 L * *',
      '0 9 * * 5#L',
      '0 9 * * 2#2',
      '0 9 15W * *',
      '0 9 ? * 1',
    ])
      expect(validateRule({ kind: 'cron', expression }, now, tokyo).ok).toBe(true)
  })

  test('accepts an every rule and keeps the weekdays sorted', () => {
    expect(rule({ ...everyWeeks(2), weekdays: [3, 1, 3] })).toEqual({
      kind: 'every',
      every: { weeks: 2 },
      at: '09:00',
      anchor: '2026-12-07',
      weekdays: [1, 3],
      timeZone: tokyo,
    })
  })

  test('uses the Host time zone when the rule has none, and keeps one it has', () => {
    expect(rule({ kind: 'cron', expression: '0 9 * * *' }, newYork)).toEqual({
      kind: 'cron',
      expression: '0 9 * * *',
      timeZone: newYork,
    })
    expect(
      rule({ kind: 'cron', expression: '0 9 * * *', timeZone: 'Europe/London' }, newYork),
    ).toMatchObject({ timeZone: 'Europe/London' })
    expect(rule(everyDays(2), newYork)).toMatchObject({ timeZone: newYork })
    expect(rule({ kind: 'once', at: '2026-12-05T09:00:00+09:00' }, newYork)).toEqual({
      kind: 'once',
      at: '2026-12-05T09:00:00+09:00',
    })
  })

  test('trims the expression it keeps', () => {
    expect(cron('  0 9 * * *  ')).toMatchObject({ expression: '0 9 * * *' })
  })
})
