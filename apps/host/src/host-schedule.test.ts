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
})
