import { describe, expect, test } from 'bun:test'

import {
  type ScheduleRule,
  absoluteTime,
  describeRule,
  hostTimeZone,
  next,
  preview,
  ruleWords,
  validate,
} from './schedule-rule.ts'

const tokyo = 'Asia/Tokyo'
const now = Date.parse('2026-12-04T00:00:00Z')
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString())

const cron = (expression: string) => {
  const result = validate({ kind: 'cron', expression }, now, tokyo)
  if (!result.ok) throw new Error(result.reason)
  return result.rule
}

describe('next', () => {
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
      'weekdays skip the weekend',
      '0 9 * * 1-5',
      '2026-12-04T00:00:00Z',
      '2026-12-07T00:00:00.000Z',
    ],
    ['every 15 minutes', '*/15 * * * *', '2026-12-04T00:07:00Z', '2026-12-04T00:15:00.000Z'],
  ]
  for (const [name, expression, after, expected] of cases)
    test(name, () => expect(iso(next(cron(expression), Date.parse(after)))).toBe(expected))

  test('a once rule fires once and then never again', () => {
    const result = validate({ kind: 'once', at: '2026-12-05T09:00:00+09:00' }, now, tokyo)
    if (!result.ok) throw new Error(result.reason)
    expect(iso(next(result.rule, now))).toBe('2026-12-05T00:00:00.000Z')
    expect(next(result.rule, Date.parse('2026-12-05T00:00:00Z'))).toBeUndefined()
  })

  test('the time zone saved in the rule decides the wall clock', () => {
    const result = validate({ kind: 'cron', expression: '0 9 * * *' }, now, 'America/New_York')
    if (!result.ok) throw new Error(result.reason)
    expect(iso(next(result.rule, now))).toBe('2026-12-04T14:00:00.000Z')
  })
})

const everyDays = (days: number) => ({
  kind: 'every',
  every: { days },
  at: '09:00',
  anchor: '2026-12-05',
})
const everyWeeks = (weeks: number) => ({
  kind: 'every',
  every: { weeks },
  at: '09:00',
  anchor: '2026-12-07',
})

const everyRule = (input: object, zone = tokyo) => {
  const result = validate(input, now, zone)
  if (!result.ok) throw new Error(result.reason)
  return result.rule
}

const series = (rule: ScheduleRule, after: string, count: number) => {
  const found: string[] = []
  let at = Date.parse(after)
  for (let i = 0; i < count; i++) {
    const n = next(rule, at)
    if (n === undefined) break
    found.push(new Date(n).toISOString().slice(0, 16))
    at = n
  }
  return found
}

describe('next of an every rule', () => {
  test('every other Monday runs only on Mondays two weeks apart from the anchor week', () => {
    const rule = everyRule(everyWeeks(2))
    expect(series(rule, '2026-12-04T00:00:00Z', 3)).toEqual([
      '2026-12-07T00:00',
      '2026-12-21T00:00',
      '2027-01-04T00:00',
    ])
  })

  test('the series depends on the anchor only, wherever the search starts', () => {
    const rule = everyRule(everyWeeks(2))
    expect(series(rule, '2027-02-28T00:00:00Z', 2)).toEqual([
      '2027-03-01T00:00',
      '2027-03-15T00:00',
    ])
    expect(series(rule, '2027-03-02T00:00:00Z', 1)).toEqual(['2027-03-15T00:00'])
  })

  test('weeks default to the weekday of the anchor', () => {
    const rule = everyRule({ ...everyWeeks(2), anchor: '2026-12-09' })
    expect(series(rule, '2026-12-04T00:00:00Z', 2)).toEqual([
      '2026-12-09T00:00',
      '2026-12-23T00:00',
    ])
  })

  test('several weekdays keep to the weeks of the anchor and skip days before the anchor', () => {
    const rule = everyRule({ ...everyWeeks(2), anchor: '2026-12-09', weekdays: [3, 1] })
    expect(series(rule, '2026-12-04T00:00:00Z', 4)).toEqual([
      '2026-12-09T00:00',
      '2026-12-21T00:00',
      '2026-12-23T00:00',
      '2027-01-04T00:00',
    ])
  })

  test('every 3 days counts calendar days across a month end', () => {
    const rule = everyRule({ ...everyDays(3), anchor: '2026-01-30' })
    expect(series(rule, '2026-02-20T00:00:00Z', 4)).toEqual([
      '2026-02-23T00:00',
      '2026-02-26T00:00',
      '2026-03-01T00:00',
      '2026-03-04T00:00',
    ])
  })

  test('the first run is the anchor day, even when it is in the future', () => {
    const rule = everyRule({ ...everyDays(3), anchor: '2026-12-20' })
    expect(series(rule, '2026-12-04T00:00:00Z', 2)).toEqual([
      '2026-12-20T00:00',
      '2026-12-23T00:00',
    ])
  })

  test('a run today is still ahead when the time has not come yet, and gone when it has', () => {
    const rule = everyRule({ ...everyDays(1), anchor: '2026-12-01' })
    expect(series(rule, '2026-12-03T23:59:59Z', 1)).toEqual(['2026-12-04T00:00'])
    expect(series(rule, '2026-12-04T00:00:00Z', 1)).toEqual(['2026-12-05T00:00'])
  })

  test('the time zone saved in the rule decides the wall clock and the anchor day', () => {
    const rule = everyRule(everyDays(1), 'America/New_York')
    expect(series(rule, '2026-12-04T00:00:00Z', 2)).toEqual([
      '2026-12-05T14:00',
      '2026-12-06T14:00',
    ])
  })

  test('a time that does not exist moves later and the day still runs once', () => {
    const rule = everyRule(
      { ...everyDays(1), at: '02:30', anchor: '2026-03-07' },
      'America/New_York',
    )
    expect(series(rule, '2026-03-07T00:00:00Z', 4)).toEqual([
      '2026-03-07T07:30',
      '2026-03-08T07:30',
      '2026-03-09T06:30',
      '2026-03-10T06:30',
    ])
  })

  test('a time that happens twice runs once, at the earlier one', () => {
    const rule = everyRule(
      { ...everyDays(1), at: '01:30', anchor: '2026-10-31' },
      'America/New_York',
    )
    expect(series(rule, '2026-10-31T00:00:00Z', 3)).toEqual([
      '2026-10-31T05:30',
      '2026-11-01T05:30',
      '2026-11-02T06:30',
    ])
  })

  test('the largest step still finds the next run', () => {
    const rule = everyRule({ ...everyWeeks(366), anchor: '2026-12-07' })
    expect(series(rule, '2026-12-08T00:00:00Z', 1)).toEqual(['2033-12-12T00:00'])
  })
})

describe('describeRule', () => {
  test('names the step, the time, the anchor and the zone', () => {
    expect(describeRule(everyRule(everyDays(3)))).toContain('3 日ごと')
    const weekly = describeRule(everyRule({ ...everyWeeks(2), weekdays: [3, 1] }))
    expect(weekly).toContain('2 週ごと')
    expect(weekly).toContain('月・水')
  })
})

describe('preview', () => {
  test('a cron rule previews three times and a once rule one', () => {
    expect(preview(cron('0 9 * * *'), now).map(iso)).toEqual([
      '2026-12-05T00:00:00.000Z',
      '2026-12-06T00:00:00.000Z',
      '2026-12-07T00:00:00.000Z',
    ])
    const once = validate({ kind: 'once', at: '2026-12-05T09:00:00+09:00' }, now, tokyo)
    if (!once.ok) throw new Error(once.reason)
    expect(preview(once.rule, now)).toHaveLength(1)
  })
})

describe('validate refuses what #204 refuses', () => {
  const refused: readonly [string, unknown][] = [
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
    ['a once without an offset', { kind: 'once', at: '2026-12-05T09:00:00' }],
    ['a once in the past', { kind: 'once', at: '2026-12-03T09:00:00+09:00' }],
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
    ['weekdays that are not integers', { ...everyWeeks(2), weekdays: ['mon'] }],
    ['an unknown kind', { kind: 'weekly' }],
    ['a non-object', 'every minute'],
  ]
  for (const [name, input] of refused)
    test(`refuses ${name}`, () => expect(validate(input, now, tokyo).ok).toBe(false))

  test('accepts the shapes it should', () => {
    for (const expression of [
      '* * * * *',
      '*/15 * * * *',
      '0 */6 * * *',
      '0 9 L * *',
      '0 9 * * 5#L',
      '0 9 * * 2#2',
    ])
      expect(validate({ kind: 'cron', expression }, now, tokyo).ok).toBe(true)
  })

  test('accepts an every rule and keeps the weekdays sorted', () => {
    const rule = everyRule({ ...everyWeeks(2), weekdays: [3, 1, 3] })
    expect(rule).toEqual({
      kind: 'every',
      every: { weeks: 2 },
      at: '09:00',
      anchor: '2026-12-07',
      weekdays: [1, 3],
      timeZone: tokyo,
    })
  })

  test('refuses a time zone croner cannot read', () => {
    expect(validate({ kind: 'cron', expression: '0 9 * * *' }, now, 'Mars/Base').ok).toBe(false)
  })
})

describe('absoluteTime', () => {
  const zone = hostTimeZone()
  const render = Date.parse('2026-12-04T03:00:00Z')

  test('writes an absolute date with no relative word', () => {
    const shown = absoluteTime(Date.parse('2026-12-11T03:00:00Z'), zone, render)
    expect(shown).toMatch(/^12\/\d{1,2} \(.\) \d{1,2}:\d{2}$/)
    expect(shown).not.toMatch(/今日|明日|あと/)
  })

  test('adds the year only when it differs from the render year', () => {
    expect(absoluteTime(Date.parse('2027-06-05T03:00:00Z'), zone, render)).toMatch(/^2027\/6\/\d /)
    expect(absoluteTime(Date.parse('2026-06-05T03:00:00Z'), zone, render)).toMatch(/^6\/\d /)
  })

  test('adds the zone only when it differs from the host zone', () => {
    const other = zone === 'Asia/Tokyo' ? 'America/New_York' : 'Asia/Tokyo'
    expect(absoluteTime(render, other, render)).toEndWith(` ${other}`)
    expect(absoluteTime(render, zone, render)).not.toContain(zone)
  })

  test('reads the wall clock of the given zone', () => {
    expect(absoluteTime(Date.parse('2026-12-04T12:54:00Z'), 'Asia/Tokyo', render)).toStartWith(
      '12/4 (金) 21:54',
    )
  })
})

describe('ruleWords', () => {
  const zone = hostTimeZone()
  const words = (expression: string) => ruleWords({ kind: 'cron', expression, timeZone: zone }, now)
  const every = (
    step: { days: number } | { weeks: number },
    weekdays?: number[],
    over: { anchor?: string; timeZone?: string } = {},
  ): ScheduleRule => ({
    kind: 'every',
    every: step,
    at: '10:00',
    anchor: '2026-12-08',
    ...(weekdays && { weekdays }),
    timeZone: zone,
    ...over,
  })

  test('puts the common cron shapes into words', () => {
    expect(words('0 9 * * *')).toEqual({ when: '毎日 9:00' })
    expect(words('0 9 * * 1-5')).toEqual({ when: '平日 9:00' })
    expect(words('30 8 * * 1,4')).toEqual({ when: '毎週 月・木 8:30' })
    expect(words('30 8 * * 1')).toEqual({ when: '毎週 月曜 8:30' })
    expect(words('0 10 1 * *')).toEqual({ when: '毎月 1 日 10:00' })
  })

  test('reads ? in the day fields like *', () => {
    expect(words('0 9 ? * *')).toEqual({ when: '毎日 9:00' })
    expect(words('0 9 * * ?')).toEqual({ when: '毎日 9:00' })
    expect(words('30 8 ? * 1')).toEqual({ when: '毎週 月曜 8:30' })
    expect(words('0 10 1 * ?')).toEqual({ when: '毎月 1 日 10:00' })
  })

  test('puts every rules into words', () => {
    expect(ruleWords(every({ days: 1 }, undefined, { anchor: '2026-12-01' }), now)).toEqual({
      when: '毎日 10:00',
    })
    expect(ruleWords(every({ days: 3 }), now)).toEqual({ when: '3 日ごと 10:00（12/8 から）' })
    expect(ruleWords(every({ weeks: 2 }), now)).toEqual({ when: '隔週 火曜 10:00（12/8 から）' })
    expect(ruleWords(every({ weeks: 3 }, [1, 4]), now)).toEqual({
      when: '3 週ごと 月・木 10:00（12/8 から）',
    })
    expect(ruleWords(every({ weeks: 1 }, [1, 4], { anchor: '2026-12-01' }), now)).toEqual({
      when: '毎週 月・木 10:00',
    })
  })

  test('adds the first date of a daily or weekly rule whose start delays its first run past the registration', () => {
    expect(ruleWords(every({ days: 1 }, undefined, { anchor: '2026-12-20' }), now).when).toBe(
      '毎日 10:00（12/20 から）',
    )
    expect(ruleWords(every({ weeks: 1 }, [1, 4]), now).when).toBe('毎週 月・木 10:00（12/10 から）')
    const later = Date.parse('2026-12-25T00:00:00Z')
    expect(
      ruleWords(every({ days: 1 }, undefined, { anchor: '2026-12-20' }), later, now).when,
    ).toBe('毎日 10:00（12/20 から）')
    expect(ruleWords(every({ days: 1 }, undefined, { anchor: '2026-12-04' }), now).when).toBe(
      '毎日 10:00',
    )
  })

  test('adds the start year of an every rule only when it differs from the render year', () => {
    expect(ruleWords(every({ weeks: 2 }, undefined, { anchor: '2027-01-05' }), now).when).toBe(
      '隔週 火曜 10:00（2027/1/5 から）',
    )
  })

  test('keeps the expression only for a cron it cannot put into words', () => {
    expect(words('*/15 * * * *')).toEqual({
      when: '決まった規則で繰り返し',
      unworded: '*/15 * * * *',
    })
    expect(words('0 9 L * *').unworded).toBe('0 9 L * *')
  })

  test('names the zone of a rule only when it differs from the host zone', () => {
    const other = zone === 'Asia/Tokyo' ? 'America/New_York' : 'Asia/Tokyo'
    expect(ruleWords({ kind: 'cron', expression: '0 9 * * *', timeZone: other }, now).when).toBe(
      `毎日 9:00（${other}）`,
    )
    expect(ruleWords(every({ weeks: 2 }, undefined, { timeZone: other }), now).when).toBe(
      `隔週 火曜 10:00（${other}、12/8 から）`,
    )
  })
})
