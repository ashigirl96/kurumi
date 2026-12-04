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
})
