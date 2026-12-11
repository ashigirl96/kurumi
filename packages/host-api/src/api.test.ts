import { describe, expect, test } from 'bun:test'

import {
  decodeShellClientFrame,
  decodeShellServerFrame,
  describeRule,
  encodeShellClientFrame,
  encodeShellServerFrame,
  formatInZone,
  formatScheduleTime,
  kurumiHome,
  SessionBusy,
  sessionBusyMessage,
  SessionNotFound,
  ShellRejected,
  shellUrl,
  type ScheduleRule,
} from './api.ts'

describe('describeRule', () => {
  const cases: readonly [string, ScheduleRule, string][] = [
    [
      'once',
      { kind: 'once', at: '2026-12-05T09:00:00+09:00' },
      'once at 2026-12-05T09:00:00+09:00',
    ],
    [
      'cron',
      { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Tokyo' },
      'cron 0 9 * * * (Asia/Tokyo)',
    ],
    [
      'every N days without weekdays',
      {
        kind: 'every',
        every: { days: 3 },
        at: '08:00',
        anchor: '2026-01-05',
        timeZone: 'Asia/Tokyo',
      },
      'every 3 days at 08:00 from 2026-01-05 (Asia/Tokyo)',
    ],
    [
      'every N weeks on weekdays names each day',
      {
        kind: 'every',
        every: { weeks: 2 },
        weekdays: [1, 3],
        at: '10:30',
        anchor: '2026-01-05',
        timeZone: 'America/New_York',
      },
      'every 2 weeks on Mon,Wed at 10:30 from 2026-01-05 (America/New_York)',
    ],
    [
      'every N weeks on all seven weekdays',
      {
        kind: 'every',
        every: { weeks: 1 },
        weekdays: [0, 1, 2, 3, 4, 5, 6],
        at: '00:00',
        anchor: '2026-01-04',
        timeZone: 'UTC',
      },
      'every 1 weeks on Sun,Mon,Tue,Wed,Thu,Fri,Sat at 00:00 from 2026-01-04 (UTC)',
    ],
  ]
  for (const [name, rule, expected] of cases)
    test(name, () => expect(describeRule(rule)).toBe(expected))
})

describe('formatInZone', () => {
  const winter = Date.parse('2026-01-15T12:00:00Z')
  const summer = Date.parse('2026-07-15T12:00:00Z')
  const cases: readonly [string, number, string, string][] = [
    ['UTC has a +00:00 offset', winter, 'UTC', '2026-01-15T12:00:00+00:00'],
    [
      'Tokyo is +09:00 and has no daylight saving',
      summer,
      'Asia/Tokyo',
      '2026-07-15T21:00:00+09:00',
    ],
    ['New York in winter is -05:00', winter, 'America/New_York', '2026-01-15T07:00:00-05:00'],
    ['New York in summer is -04:00', summer, 'America/New_York', '2026-07-15T08:00:00-04:00'],
    [
      'midnight is 00, not 24',
      Date.parse('2026-12-04T15:00:00Z'),
      'Asia/Tokyo',
      '2026-12-05T00:00:00+09:00',
    ],
  ]
  for (const [name, ms, zone, expected] of cases)
    test(name, () => expect(formatInZone(ms, zone)).toBe(expected))

  test('a time zone Intl cannot read throws RangeError', () => {
    expect(() => formatInZone(winter, 'Not/AZone')).toThrow(RangeError)
  })
})

describe('formatScheduleTime', () => {
  const ms = Date.parse('2026-12-04T15:00:00Z')
  const cases: readonly [string, ScheduleRule, string][] = [
    [
      'once is shown in UTC',
      { kind: 'once', at: '2026-12-05T09:00:00+09:00' },
      '2026-12-04T15:00:00+00:00',
    ],
    [
      'cron is shown in the rule time zone',
      { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Tokyo' },
      '2026-12-05T00:00:00+09:00',
    ],
    [
      'every is shown in the rule time zone',
      {
        kind: 'every',
        every: { days: 1 },
        at: '09:00',
        anchor: '2026-01-05',
        timeZone: 'America/New_York',
      },
      '2026-12-04T10:00:00-05:00',
    ],
  ]
  for (const [name, rule, expected] of cases)
    test(name, () => expect(formatScheduleTime(rule, ms)).toBe(expected))
})

describe('sessionBusyMessage', () => {
  const cases: readonly [string, ConstructorParameters<typeof SessionBusy>[0]['reason'], string][] =
    [
      [
        'running names the run',
        { _tag: 'running', runId: 'r9' },
        'session s1 is busy: run r9 is running',
      ],
      ['removing', { _tag: 'removing' }, 'session s1 is busy: it is being removed'],
      [
        'shell',
        { _tag: 'shell' },
        'session s1 is busy: a shell is open in it; exit the shell first',
      ],
      [
        'staleSandbox',
        { _tag: 'staleSandbox' },
        'session s1 is busy: the old agent sandbox is not confirmed gone; try again once its container is removed',
      ],
    ]
  for (const [name, reason, expected] of cases)
    test(name, () =>
      expect(sessionBusyMessage(new SessionBusy({ id: 's1', reason }))).toBe(expected),
    )
})

describe('Shell の frame', () => {
  test('断りも終了も JSON の text frame として往復でき、SessionBusy は理由 shell を保つ', () => {
    for (const frame of [
      { _tag: 'opened' },
      { _tag: 'exited', code: 130 },
      new SessionBusy({ id: 's1', reason: { _tag: 'shell' } }),
      new SessionNotFound({ id: 's1' }),
      new ShellRejected({ message: 'no docker' }),
    ] as const) {
      const decoded = decodeShellServerFrame(encodeShellServerFrame(frame))
      expect(decoded).toEqual(frame)
    }
    expect(
      decodeShellServerFrame(
        encodeShellServerFrame(new SessionBusy({ id: 's1', reason: { _tag: 'shell' } })),
      ),
    ).toBeInstanceOf(SessionBusy)
  })

  test('画面の大きさの変更は resize の text frame で、大きさが範囲外なら読めない', () => {
    expect(
      decodeShellClientFrame(encodeShellClientFrame({ _tag: 'resize', columns: 100, rows: 30 })),
    ).toEqual({ _tag: 'resize', columns: 100, rows: 30 })
    expect(() => decodeShellClientFrame('{"_tag":"resize","columns":0,"rows":30}')).toThrow()
  })

  test('URL は http を ws にし、Session を省いた Shell は sessionId を持たない', () => {
    expect(shellUrl('http://127.0.0.1:7420', { columns: 80, rows: 24 })).toBe(
      'ws://127.0.0.1:7420/api/shell?columns=80&rows=24',
    )
    expect(shellUrl('http://127.0.0.1:7420', { sessionId: 's1', columns: 80, rows: 24 })).toBe(
      'ws://127.0.0.1:7420/api/shell?sessionId=s1&columns=80&rows=24',
    )
  })
})

describe('kurumiHome', () => {
  const cases: readonly [string, Record<string, string | undefined>, string][] = [
    ['defaults to .kurumi under the user home', {}, '/home/me/.kurumi'],
    ['uses an absolute KURUMI_HOME as is', { KURUMI_HOME: '/srv/kurumi' }, '/srv/kurumi'],
    [
      'puts a relative KURUMI_HOME under the cwd',
      { KURUMI_HOME: '.kurumi' },
      `${process.cwd()}/.kurumi`,
    ],
  ]
  for (const [name, env, expected] of cases)
    test(name, () => expect(kurumiHome(env, '/home/me')).toBe(expected))
})
