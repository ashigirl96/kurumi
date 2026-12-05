import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { readableTime } from '@kurumi/agent-runtime/schedule/rule'

import { harness } from './cli-harness.ts'

let h: ReturnType<typeof harness>
beforeEach(() => void (h = harness()))
afterEach(() => h.cleanup())

const thread = ['--conversation', 'C1', '--thread', '1.1']

const setup = async () => {
  await h.run(['migrate'])
  await h.run(['set', '--slack-user', 'U1'])
  await h.run(['access', 'set', '--conversation', 'C1', '--access', 'user'])
  const db = new Database(join(h.home, 'kurumi.db'))
  const parent = db
    .query<{ id: number }, []>("select id from conversations where room = 'C1'")
    .get()!.id
  db.run(
    "INSERT INTO conversations (channel, agent, room, thread_root, parent_id, kind, style, created_by) VALUES ('slack', 'kurumi', 'C1', '1.1', ?, 'channel', null, 'mention')",
    [parent],
  )
  return db
}

describe('kurumi schedule', () => {
  test('add registers an active schedule for the thread, owned by the user, and shows the next times', async () => {
    const db = await setup()
    const added = await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      '朝の要約',
      '--summary',
      '要約',
      '--cron',
      '0 9 * * *',
    ])
    expect(added.code).toBe(0)
    expect(added.out.split('\n')[0]).toBe('added schedule 1')
    expect(added.out.split('\n').filter((l) => l.startsWith('next: '))).toHaveLength(3)
    expect(
      db
        .query(
          'select agent, request, registrant, registrant_is_user as isUser, state, delivery, late_limit_ms as late from schedules',
        )
        .all(),
    ).toEqual([
      {
        agent: 'kurumi',
        request: '朝の要約',
        registrant: 'U1',
        isUser: 1,
        state: 'active',
        delivery: 'here',
        late: 3_600_000,
      },
    ])
    const listed = await h.run(['schedule', 'list'])
    expect(listed.out.split('\t').slice(0, 4)).toEqual(['1', 'kurumi', 'C1/1.1', 'active'])
    expect(listed.out).toContain('朝の要約')
    db.close()
  })

  test('a one-off at a time with an offset has a 24 hour late limit and one next time', async () => {
    const db = await setup()
    const at = new Date(Date.now() + 3_600_000).toISOString()
    const added = await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      '一度だけ',
      '--summary',
      '要約',
      '--summary',
      '要約',
      '--at',
      at,
    ])
    expect(added.code).toBe(0)
    expect(added.out.split('\n').filter((l) => l.startsWith('next: '))).toHaveLength(1)
    expect(db.query('select late_limit_ms as late from schedules').get()).toEqual({
      late: 86_400_000,
    })
    const late = await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
      '--late-limit',
      '5',
    ])
    expect(late.code).toBe(0)
    expect(db.query('select late_limit_ms as late from schedules where id = 2').get()).toEqual({
      late: 300_000,
    })
    db.close()
  })

  test('every-weeks with weekdays and every-days register every rules in the Host time zone', async () => {
    const db = await setup()
    const weekly = await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      '隔週',
      '--summary',
      '要約',
      '--every-weeks',
      '2',
      '--at',
      '09:00',
      '--anchor',
      '2026-12-07',
      '--weekdays',
      'mon,wed',
    ])
    expect(weekly.code).toBe(0)
    expect(weekly.out.split('\n').filter((l) => l.startsWith('next: '))).toHaveLength(3)
    const daily = await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      '3 日',
      '--summary',
      '要約',
      '--every-days',
      '3',
      '--at',
      '07:30',
      '--anchor',
      '2026-12-05',
    ])
    expect(daily.code).toBe(0)
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(
      db
        .query<{ rule: string }, []>('select rule from schedules order by id')
        .all()
        .map((r) => JSON.parse(r.rule)),
    ).toEqual([
      {
        kind: 'every',
        every: { weeks: 2 },
        at: '09:00',
        anchor: '2026-12-07',
        weekdays: [1, 3],
        timeZone,
      },
      { kind: 'every', every: { days: 3 }, at: '07:30', anchor: '2026-12-05', timeZone },
    ])
    expect((await h.run(['schedule', 'list'])).out).toContain('2 週ごとの 月・水 09:00')
    db.close()
  })

  test('pause, resume and remove change the state, and a second press changes nothing', async () => {
    const db = await setup()
    await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    const state = () =>
      db
        .query<{ state: string; reason: string | null; nextAt: number | null }, []>(
          'select state, end_reason as reason, next_at as nextAt from schedules',
        )
        .get()!
    expect((await h.run(['schedule', 'pause', '1'])).out).toBe('paused schedule 1')
    expect(state().state).toBe('paused')
    expect((await h.run(['schedule', 'list'])).out.split('\t')[6]).toBe('-')
    expect((await h.run(['schedule', 'pause', '1'])).out).toBe('schedule 1 is not active')
    expect((await h.run(['schedule', 'resume', '1'])).out).toBe('resumed schedule 1')
    expect(state().state).toBe('active')
    expect(state().nextAt).toBeGreaterThan(Date.now())
    expect((await h.run(['schedule', 'remove', '1'])).out).toBe('removed schedule 1')
    expect(state()).toMatchObject({ state: 'ended', reason: 'removed', nextAt: null })
    expect((await h.run(['schedule', 'remove', '1'])).out).toBe('schedule 1 is already removed')
    expect((await h.run(['schedule', 'pause', '9'])).code).toBe(1)
    db.close()
  })

  test('runs lists each occurrence with what became of it', async () => {
    const db = await setup()
    await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    const insert = (scheduledAt: number, outcome: string) =>
      db.run(
        'insert into occurrences (schedule_id, scheduled_at, recorded_at, outcome) values (1, ?, ?, ?)',
        [scheduledAt, scheduledAt, outcome],
      )
    insert(Date.parse('2026-12-04T00:01:00Z'), 'late')
    insert(Date.parse('2026-12-04T00:02:00Z'), 'overlap')
    insert(Date.parse('2026-12-04T00:03:00Z'), 'woke')
    db.run(
      "insert into inbound_messages (conversation_id, platform_message_id, sender, mentioned, body, received_at, outcome, occurrence_id) select conversation_id, 'occurrence:3', 'U1', 1, 'x', 0, 'answered', 3 from schedules",
    )
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const shown = (minute: string) => readableTime(Date.parse(`2026-12-04T00:${minute}:00Z`), zone)
    expect((await h.run(['schedule', 'runs', '1'])).out.split('\n')).toEqual([
      `${shown('03')}\twoke\tanswered`,
      `${shown('02')}\tskipped\tprevious run still going`,
      `${shown('01')}\tskipped\tlate`,
    ])
    db.close()
  })

  test('show prints the Wake Check and why each run failed, and says none for a schedule without one', async () => {
    const db = await setup()
    await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    expect((await h.run(['schedule', 'show', '1'])).out.split('\n')).toEqual([
      'schedule 1\tactive\tx',
      'summary\t要約',
      'check\tnone',
    ])
    db.run('update schedules set "check" = ? where id = 1', [
      JSON.stringify({ connection: 'gh', script: 'const a = 1\nreturn { wake: false }' }),
    ])
    const insert = (minute: string, outcome: string, failure: string | null = null) =>
      db.run(
        'insert into occurrences (schedule_id, scheduled_at, recorded_at, outcome, check_failure) values (1, ?, ?, ?, ?)',
        [Date.parse(`2026-12-04T00:${minute}:00Z`), 0, outcome, failure],
      )
    insert('01', 'quiet')
    insert('02', 'check-failed', 'upstream:503')
    insert('03', 'stopped')
    insert('04', 'checking')
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const shown = (minute: string) => readableTime(Date.parse(`2026-12-04T00:${minute}:00Z`), zone)
    const runs = [
      `${shown('04')}\tchecking`,
      `${shown('03')}\tskipped\tstopped while the check ran`,
      `${shown('02')}\tskipped\tcheck failed\tupstream:503`,
      `${shown('01')}\tskipped\tthe check said not to wake`,
    ]
    expect((await h.run(['schedule', 'show', '1'])).out.split('\n')).toEqual([
      'schedule 1\tactive\tx',
      'summary\t要約',
      'check\tConnection gh',
      '  const a = 1',
      '  return { wake: false }',
      'check state\tnone',
      ...runs,
    ])
    expect((await h.run(['schedule', 'runs', '1'])).out.split('\n')).toEqual(runs)
    expect((await h.run(['schedule', 'show', '9'])).code).toBe(1)
    db.close()
  })

  test('show prints the check state, and reset-check clears it and stops a running check', async () => {
    const db = await setup()
    await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    db.run('update schedules set "check" = ?, check_state = ? where id = 1', [
      JSON.stringify({ connection: 'gh', script: 'return { wake: false }' }),
      JSON.stringify({ cursor: 'a b' }),
    ])
    db.run(
      "insert into occurrences (schedule_id, scheduled_at, recorded_at, outcome) values (1, ?, 0, 'checking')",
      [Date.parse('2026-12-04T00:01:00Z')],
    )
    const stateLine = async () =>
      (await h.run(['schedule', 'show', '1'])).out
        .split('\n')
        .find((l) => l.startsWith('check state'))
    expect(await stateLine()).toBe('check state\t{"cursor":"a b"}')

    const reset = await h.run(['schedule', 'reset-check', '1'])
    expect([reset.code, reset.out]).toEqual([0, 'reset the check state of schedule 1'])
    expect(await stateLine()).toBe('check state\tnone')
    expect(db.query('select outcome from occurrences').all()).toEqual([{ outcome: 'stopped' }])

    const again = await h.run(['schedule', 'reset-check', '1'])
    expect([again.code, again.out]).toEqual([0, 'schedule 1 has no check state'])
    expect((await h.run(['schedule', 'reset-check', '9'])).code).toBe(1)
    db.close()
  })

  test('refuses what cannot be registered', async () => {
    const db = await setup()
    const add = (...rest: string[]) =>
      h.run(['schedule', 'add', ...thread, '--request', 'x', '--summary', '要約', ...rest])
    expect((await add()).code).toBe(1)
    expect((await add('--cron', '* * * * *', '--at', '2099-01-01T00:00:00Z')).code).toBe(1)
    expect((await add('--cron', '0 0 9 * * *')).err).toContain('5 欄')
    expect((await add('--at', '2020-01-01T00:00:00Z')).err).toContain('過去')
    expect((await add('--cron', '* * * * *', '--late-limit', 'soon')).code).toBe(1)
    const every = ['--at', '09:00', '--anchor', '2026-12-07']
    expect((await add('--every-days', '0', ...every)).err).toContain('1 から 366')
    expect((await add('--every-days', '367', ...every)).code).toBe(1)
    expect(
      (await add('--every-days', '3', '--at', '09:00', '--anchor', '2026-02-30')).err,
    ).toContain('実在')
    expect((await add('--every-days', '3', ...every, '--weekdays', 'mon')).err).toContain(
      'weeks のとき',
    )
    expect((await add('--every-weeks', '2', ...every, '--weekdays', 'funday')).err).toContain(
      'funday',
    )
    expect((await add('--every-days', '3', '--every-weeks', '2', ...every)).code).toBe(1)
    expect((await add('--every-days', '3', '--cron', '* * * * *', ...every)).code).toBe(1)
    expect((await add('--every-days', '3', '--anchor', '2026-12-07')).err).toContain('--at')
    expect((await add('--every-days', '3', '--at', '09:00')).err).toContain('--anchor')
    expect((await add('--cron', '* * * * *', '--anchor', '2026-12-07')).code).toBe(1)
    expect(
      (
        await h.run([
          'schedule',
          'add',
          '--conversation',
          'C9',
          '--request',
          'x',
          '--summary',
          '要約',
          '--cron',
          '* * * * *',
        ])
      ).code,
    ).toBe(1)
    expect(db.query('select count(*) as n from schedules').get()).toEqual({ n: 0 })
    db.close()
  })

  test('set switches the delivery from the next occurrence, and a second switch changes nothing', async () => {
    const db = await setup()
    await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    const column = () =>
      db.query('select delivery, request, late_limit_ms as late from schedules').get()
    expect((await h.run(['schedule', 'set', '1', '--delivery', 'new-post'])).out).toBe(
      'changed schedule 1',
    )
    expect(column()).toEqual({ delivery: 'new-post', request: 'x', late: 3_600_000 })
    expect((await h.run(['schedule', 'set', '1', '--delivery', 'new-post'])).out).toBe(
      'schedule 1 is unchanged',
    )
    const listed = await h.run(['schedule', 'list'])
    expect(listed.out.split('\t')).toContain('new-post')
    expect(
      (
        await h.run([
          'schedule',
          'set',
          '1',
          '--request',
          'y',
          '--summary',
          '要約',
          '--late-limit',
          '5',
          '--delivery',
          'here',
        ])
      ).out,
    ).toBe('changed schedule 1')
    expect(column()).toEqual({ delivery: 'here', request: 'y', late: 300_000 })
    db.close()
  })

  test('set refuses what cannot be changed', async () => {
    const db = await setup()
    await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    expect((await h.run(['schedule', 'set', '1'])).code).toBe(1)
    expect((await h.run(['schedule', 'set', '1', '--delivery', 'elsewhere'])).code).toBe(2)
    expect((await h.run(['schedule', 'set', '1', '--late-limit', 'soon'])).code).toBe(1)
    expect((await h.run(['schedule', 'set', '1', '--request', '', '--summary', '要約'])).code).toBe(
      1,
    )
    expect((await h.run(['schedule', 'set', '9', '--delivery', 'here'])).code).toBe(1)
    await h.run(['schedule', 'remove', '1'])
    expect((await h.run(['schedule', 'set', '1', '--delivery', 'new-post'])).out).toBe(
      'schedule 1 is unchanged',
    )
    expect(db.query('select delivery from schedules').get()).toEqual({ delivery: 'here' })
    db.close()
  })

  test('add and list show times as a readable wall clock in the schedule time zone, not as UTC', async () => {
    const db = await setup()
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const added = await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      '朝の要約',
      '--summary',
      '要約',
      '--cron',
      '0 9 * * *',
    ])
    const times = added.out.split('\n').filter((l) => l.startsWith('next: '))
    for (const time of times)
      expect(time).toMatch(new RegExp(`^next: \\d{4}-\\d\\d-\\d\\d \\(.\\) 09:00 ${zone}$`))
    const listed = await h.run(['schedule', 'list'])
    expect(listed.out.split('\t')[6]).toBe(times[0]!.slice('next: '.length))
    expect(added.out).not.toContain('T0')
    db.close()
  })

  test('set changes the rule, recomputes the next time and queues a rewrite of the registration message', async () => {
    const db = await setup()
    await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--summary',
      '要約',
      '--cron',
      '0 9 * * *',
    ])
    const before = db.query('select next_at as at from schedules').get()
    const set = await h.run(['schedule', 'set', '1', '--cron', '30 18 * * 1'])
    expect(set.out).toBe('changed schedule 1')
    expect(db.query('select next_at as at from schedules').get()).not.toEqual(before)
    expect(db.query('select rule from schedules').get()).toMatchObject({
      rule: expect.stringContaining('30 18 * * 1'),
    })
    expect(
      db.query('select kind, schedule_id as id, state from outbound_messages order by id').all(),
    ).toEqual([
      { kind: 'schedule', id: null, state: 'pending' },
      { kind: 'schedule-refresh', id: 1, state: 'pending' },
    ])
    expect((await h.run(['schedule', 'set', '1', '--cron', '30 18 * * 1'])).out).toBe(
      'schedule 1 is unchanged',
    )
    expect((await h.run(['schedule', 'set', '1', '--cron', '* * * * * *'])).code).toBe(1)
    db.close()
  })

  test('a new rule without --late-limit takes the late limit of the new rule', async () => {
    const db = await setup()
    await h.run([
      'schedule',
      'add',
      ...thread,
      '--request',
      'x',
      '--summary',
      '要約',
      '--summary',
      '要約',
      '--cron',
      '0 9 * * *',
    ])
    await h.run(['schedule', 'set', '1', '--late-limit', '5'])
    const lateLimit = () =>
      db.query<{ ms: number }, []>('select late_limit_ms as ms from schedules').get()!.ms
    expect(lateLimit()).toBe(5 * 60_000)
    await h.run(['schedule', 'set', '1', '--at', '2099-01-01T00:00:00Z'])
    expect(lateLimit()).toBe(24 * 3_600_000)
    await h.run(['schedule', 'set', '1', '--cron', '0 10 * * *', '--late-limit', '7'])
    expect(lateLimit()).toBe(7 * 60_000)
    await h.run(['schedule', 'set', '1', '--cron', '0 11 * * *'])
    expect(lateLimit()).toBe(3_600_000)
    db.close()
  })

  test('resume of a schedule of someone else counts the limit again', async () => {
    const db = await setup()
    for (let i = 0; i < 2; i += 1)
      await h.run([
        'schedule',
        'add',
        ...thread,
        '--request',
        '依頼',
        '--summary',
        '要約',
        '--summary',
        '要約',
        '--cron',
        '0 9 * * *',
      ])
    db.run("update schedules set registrant = 'U2', registrant_is_user = 0, expires_at = ?", [
      Date.now() + 86_400_000,
    ])
    await h.run(['agent', 'set', '--schedule-limit', '1'])
    await h.run(['schedule', 'pause', '1'])
    const refused = await h.run(['schedule', 'resume', '1'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('1 件')
    await h.run(['schedule', 'pause', '2'])
    expect((await h.run(['schedule', 'resume', '1'])).out).toBe('resumed schedule 1')
    db.close()
  })

  test('add needs the user to be set', async () => {
    await h.run(['migrate'])
    const added = await h.run([
      'schedule',
      'add',
      '--conversation',
      'C1',
      '--request',
      'x',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    expect(added.code).toBe(1)
    expect(added.err).toContain('--slack-user')
  })

  test('agent set takes the limit and the days for schedules of others, which show prints, and refuses anything but a whole number', async () => {
    await h.run(['migrate'])
    expect((await h.run(['show'])).out).toContain('schedules by others: 3 each, 30 days')
    expect(
      (await h.run(['agent', 'set', '--schedule-limit', '5', '--schedule-days', '10'])).code,
    ).toBe(0)
    expect((await h.run(['show'])).out).toContain('schedules by others: 5 each, 10 days')
    for (const bad of ['0', 'x', '1.5']) {
      const refused = await h.run(['agent', 'set', '--schedule-limit', bad])
      expect(refused.code).toBe(1)
      expect(refused.err).toContain('--schedule-limit')
    }
  })

  test('extend moves the expiry of a schedule of someone else, revives an expired one within the limit, and refuses a schedule without an expiry', async () => {
    const db = await setup()
    const add = () =>
      h.run([
        'schedule',
        'add',
        ...thread,
        '--request',
        '依頼',
        '--summary',
        '要約',
        '--summary',
        '要約',
        '--cron',
        '0 9 * * *',
      ])
    await add()
    expect((await h.run(['schedule', 'extend', '1'])).err).toContain('期限は無い')
    await add()
    await add()
    const day = 86_400_000
    db.run(
      "update schedules set registrant = 'U2', registrant_is_user = 0, expires_at = ? where id in (2, 3)",
      [Date.now() + day],
    )
    const extended = await h.run(['schedule', 'extend', '2', '--days', '2'])
    expect(extended.out).toBe('extended schedule 2')
    const expiry = db
      .query<{ e: number }, []>('select expires_at as e from schedules where id = 2')
      .get()!.e
    expect(expiry).toBeGreaterThan(Date.now() + 2.9 * day)
    expect(expiry).toBeLessThan(Date.now() + 3.1 * day)

    db.run(
      "update schedules set state = 'ended', end_reason = 'expired', next_at = null, expires_at = ? where id = 2",
      [Date.now() - day],
    )
    await h.run(['agent', 'set', '--schedule-limit', '1'])
    const refused = await h.run(['schedule', 'extend', '2'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('1 件')
    expect(db.query('select state from schedules where id = 2').get()).toEqual({ state: 'ended' })
    await h.run(['agent', 'set', '--schedule-limit', '2'])
    expect((await h.run(['schedule', 'extend', '2'])).out).toBe('extended schedule 2')
    expect(
      db
        .query(
          'select state, end_reason as r, next_at is not null as scheduled from schedules where id = 2',
        )
        .get(),
    ).toEqual({ state: 'active', r: null, scheduled: 1 })
    expect((await h.run(['schedule', 'extend', '9'])).code).toBe(1)
    expect((await h.run(['schedule', 'extend', '2', '--days', '0'])).code).toBe(1)
    db.close()
  })
})
