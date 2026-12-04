import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  closeHarness,
  createHome,
  dm,
  openHarness,
  serveHost,
  setupBase,
  until,
} from './host-test-kit.ts'
import { lockSupported } from './lock.ts'

let h: ReturnType<typeof openHarness>
beforeEach(() => void (h = openHarness()))
afterEach(closeHarness)

const query = (sql: string) => {
  const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>(sql).all()
  } finally {
    db.close()
  }
}

const parkedSecondTurn = [
  [{ kind: 'say', text: '返事' }],
  [
    { kind: 'park', name: 'hold' },
    { kind: 'say', text: '返事' },
  ],
]

const startWithClock = async (steps: unknown[][]) => {
  await setupBase()
  await createHome()
  const clockFile = join(h.dir, 'schedule-clock')
  const setClock = (ms: number) => writeFileSync(clockFile, String(ms))
  setClock(Date.now())
  serveHost('reply', { schedule: { clockFile, intervalMs: 50 }, steps })
  await until('connected', () => h.slack.openConnections() === 1)
  h.slack.send(dm('e1', 'D1', '1.1'))
  await until('first reply', () => h.slack.posts.length === 1)
  await until('first indicator cleared', () => h.slack.statuses.at(-1)?.status === 'active')
  return setClock
}

const interruptedNotices = () => h.slack.posts.filter((p) => p.text === '作業を中断しました。')

const running = () => query("select id from turns where state = 'running'").length

describe.skipIf(!lockSupported)('a schedule registered from the CLI on a running Host', () => {
  test('wakes the agent in the thread each time the Host clock reaches a due time', async () => {
    await setupBase()
    await createHome()
    const clockFile = join(h.dir, 'schedule-clock')
    const setClock = (ms: number) => writeFileSync(clockFile, String(ms))
    setClock(Date.now())
    serveHost('reply', { schedule: { clockFile, intervalMs: 50 } })
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('first reply', () => h.slack.posts.length === 1)

    const added = await h.run([
      'schedule',
      'add',
      '--conversation',
      'D1',
      '--thread',
      '1.1',
      '--request',
      '朝の要約',
      '--cron',
      '* * * * *',
    ])
    expect(added.code).toBe(0)
    setClock(Date.now() + 61_000)
    await until('woken', () => h.slack.posts.length === 2)
    setClock(Date.now() + 122_000)
    await until('woken again', () => h.slack.posts.length === 3)

    expect(h.slack.posts.slice(1).map((p) => [p.channel, p.thread_ts, p.text])).toEqual([
      ['D1', '1.1', '返事'],
      ['D1', '1.1', '返事'],
    ])
    expect(
      query('select outcome from occurrences order by scheduled_at')
        .map((r) => r.outcome)
        .includes('woke'),
    ).toBe(true)
    const runs = await h.run(['schedule', 'runs', '1'])
    expect(runs.out).toContain('woke\tanswered')
  })

  test('switching to new-post posts a root in the main stream each time and answers in the thread under it', async () => {
    await setupBase()
    await createHome()
    const clockFile = join(h.dir, 'schedule-clock')
    const setClock = (ms: number) => writeFileSync(clockFile, String(ms))
    setClock(Date.now())
    serveHost('reply', { schedule: { clockFile, intervalMs: 50 } })
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('first reply', () => h.slack.posts.length === 1)

    await h.run([
      'schedule',
      'add',
      '--conversation',
      'D1',
      '--request',
      '朝の要約',
      '--cron',
      '* * * * *',
    ])
    expect((await h.run(['schedule', 'set', '1', '--delivery', 'new-post'])).code).toBe(0)
    setClock(Date.now() + 61_000)
    await until('first reply in thread', () => h.slack.posts.length === 3)
    setClock(Date.now() + 122_000)
    await until('second reply in thread', () => h.slack.posts.length === 5)

    const [root1, reply1, root2, reply2] = h.slack.posts.slice(1)
    expect([root1, root2].map((p) => [p?.channel, p?.thread_ts])).toEqual([
      ['D1', undefined],
      ['D1', undefined],
    ])
    expect(reply1?.thread_ts).toBe(root1?.ts)
    expect(reply2?.thread_ts).toBe(root2?.ts)
    expect(reply1?.thread_ts).not.toBe(reply2?.thread_ts)
    expect(
      query(
        'select count(*) as n from conversations where parent_id is not null and thread_root in (select platform_message_id from outbound_posts)',
      ),
    ).toEqual([{ n: 2 }])
    expect((await h.run(['schedule', 'runs', '1'])).out).toContain('woke\tanswered')
  })

  test('shows the working indicator on a thread occurrence, and stopping from it posts the interruption notice', async () => {
    const setClock = await startWithClock(parkedSecondTurn)
    expect(
      (
        await h.run([
          'schedule',
          'add',
          '--conversation',
          'D1',
          '--thread',
          '1.1',
          '--request',
          '朝の要約',
          '--cron',
          '* * * * *',
        ])
      ).code,
    ).toBe(0)
    const shown = h.slack.statuses.length
    setClock(Date.now() + 61_000)
    await until('indicator shown', () => h.slack.statuses.length > shown)
    expect(h.slack.statuses.slice(shown)).toMatchObject([
      { channel_id: 'D1', thread_ts: '1.1', status: 'processing' },
    ])

    h.slack.sendStop({ envelopeId: 's1', channel: 'D1', user: 'U1', threadTs: '1.1' })
    await until('interruption notice', () => interruptedNotices().length === 1)
    expect(interruptedNotices()[0]).toMatchObject({ channel: 'D1', thread_ts: '1.1' })
    await until('indicator cleared', () => h.slack.statuses.at(-1)?.status === 'active')
    expect(query('select state from turns order by id').map((r) => r.state)).toEqual([
      'completed',
      'interrupted',
    ])
  })

  test('shows no indicator on a timeline main-flow occurrence, which kurumi conversation stop interrupts', async () => {
    const setClock = await startWithClock(parkedSecondTurn)
    expect(
      (await h.run(['style', 'set', '--conversation', 'D1', '--style', 'timeline'])).code,
    ).toBe(0)
    expect(
      (
        await h.run([
          'schedule',
          'add',
          '--conversation',
          'D1',
          '--request',
          '朝の要約',
          '--cron',
          '* * * * *',
        ])
      ).code,
    ).toBe(0)
    const shown = h.slack.statuses.length
    setClock(Date.now() + 61_000)
    await until('turn running', () =>
      query('select state from turns').some((r) => r.state === 'running'),
    )
    await Bun.sleep(300)
    expect(h.slack.statuses.length).toBe(shown)

    expect((await h.run(['conversation', 'stop', '--conversation', 'D1'])).code).toBe(0)
    await until('interruption notice', () => interruptedNotices().length === 1)
    expect(interruptedNotices()[0]).toMatchObject({ channel: 'D1' })
    expect(h.slack.statuses.length).toBe(shown)
  })

  test('a change of the occurrence slots with kurumi set reaches the running Host at the next sweep', async () => {
    await setupBase()
    await createHome()
    expect((await h.run(['set', '--occurrence-slots', '1'])).code).toBe(0)
    const clockFile = join(h.dir, 'schedule-clock')
    const setClock = (ms: number) => writeFileSync(clockFile, String(ms))
    setClock(Date.now())
    serveHost('reply', {
      schedule: { clockFile, intervalMs: 50 },
      steps: [
        [{ kind: 'say', text: '返事' }],
        [{ kind: 'say', text: '返事' }],
        [
          { kind: 'park', name: 'hold' },
          { kind: 'say', text: '返事' },
        ],
      ],
    })
    await until('connected', () => h.slack.openConnections() === 1)
    for (const [id, room] of [
      ['e1', 'D1'],
      ['e2', 'D2'],
    ] as const) {
      h.slack.send(dm(id, room, '1.1'))
      await until(`reply in ${room}`, () => h.slack.posts.some((p) => p.channel === room))
      expect(
        (
          await h.run([
            'schedule',
            'add',
            '--conversation',
            room,
            '--thread',
            '1.1',
            '--request',
            '要約',
            '--cron',
            '* * * * *',
          ])
        ).code,
      ).toBe(0)
    }
    setClock(Date.now() + 61_000)
    await until('one occurrence turn runs', () => running() === 1)
    await Bun.sleep(400)
    expect(running()).toBe(1)

    expect((await h.run(['set', '--occurrence-slots', '2'])).code).toBe(0)
    await until('the waiting occurrence turn runs', () => running() === 2)
  })
})
