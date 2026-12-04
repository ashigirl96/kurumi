import { describe, expect, test } from 'bun:test'

import { next, preview, validate } from './schedule-rule.ts'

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
    [
      'an every rule, which is not supported yet',
      { kind: 'every', every: { days: 3 }, at: '09:00', anchor: '2026-12-05' },
    ],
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

  test('refuses a time zone croner cannot read', () => {
    expect(validate({ kind: 'cron', expression: '0 9 * * *' }, now, 'Mars/Base').ok).toBe(false)
  })
})
