import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { lockSupported } from '@kurumi/home/lock'

import {
  closeHarness,
  createHome,
  openHarness,
  serveHost,
  setupBase,
  until,
} from './host-test-kit.ts'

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

const mention = (id: string, user: string) => ({
  type: 'events_api',
  envelope_id: id,
  payload: {
    event: {
      type: 'message',
      channel: 'C1',
      channel_type: 'channel',
      ts: id,
      text: `<@${h.slack.identity.botUserId}> 毎分お願い`,
      user,
    },
  },
})

const everyMinute = {
  kind: 'tool',
  name: 'mcp__kurumi__schedule_create',
  input: {
    request: '毎分の要約',
    summary: '要約',
    rule: { kind: 'cron', expression: '* * * * *' },
  },
} as const

const turn = [everyMinute, { kind: 'say', text: '登録しました' }]

const day = 86_400_000

const start = async (steps: unknown[][] = [turn], settings: string[] = []) => {
  await setupBase()
  await createHome()
  if (settings.length > 0)
    expect((await h.run(['agent', 'set', '--agent', 'kurumi', ...settings])).code).toBe(0)
  expect(
    (await h.run(['access', 'set', '--conversation', 'C1', '--access', 'everyone'])).code,
  ).toBe(0)
  const clockFile = join(h.dir, 'schedule-clock')
  const setClock = (ms: number) => writeFileSync(clockFile, String(ms))
  setClock(Date.now())
  const host = serveHost('reply', { schedule: { clockFile, intervalMs: 50 }, steps })
  await until('connected', () => h.slack.openConnections() === 1)
  return { host, setClock }
}

const dmNotice = (text: string) =>
  h.slack.posts.find((p) => p.channel === 'D1' && JSON.stringify(p.blocks).includes(text))

const dmUpdates = () => h.slack.updates.filter((u) => u.channel === 'D1')

const noticeRecorded = () => query('select id from schedule_notices where dm_ts is not null')

const press = (user = 'U1', overrides: { channel?: string; messageTs?: string } = {}) => {
  const post = dmNotice('schedule:stop')!
  h.slack.sendAction({
    user,
    actionId: 'schedule:stop',
    value: 'schedule:notice:1',
    channel: post.channel,
    messageTs: post.ts,
    ...overrides,
  })
}

const slow = 20_000

describe.skipIf(!lockSupported)('a schedule a person other than the user registers', () => {
  test(
    'is registered with an expiry, tells the user in a DM with a stop button, and the button stops the next occurrences',
    async () => {
      const { setClock } = await start()
      h.slack.send(mention('1.1', 'U2'))
      await until('notice recorded', () => noticeRecorded().length === 1)

      expect(
        query('select registrant, registrant_is_user as isUser, expires_at from schedules'),
      ).toEqual([expect.objectContaining({ registrant: 'U2', isUser: 0 })])
      expect(query('select expires_at as e from schedules')[0]!['e']).toBeGreaterThan(
        Date.now() + 29 * day,
      )
      const notice = dmNotice('schedule:stop')!
      const text = JSON.stringify(notice.blocks)
      for (const part of [
        '<@U2> さんが <#C1> のスレッドで予定を作りました',
        '要約',
        '決まった規則で繰り返し',
        'この予定を止める',
      ])
        expect(text).toContain(part)
      for (const part of ['利用者以外', 'Agent']) expect(text).not.toContain(part)
      for (const part of [
        '毎分の要約',
        'あなた以外の人が登録した予定です',
        '確認を待たずに動いています',
      ])
        expect(text).toContain(part)
      const visible = JSON.stringify(
        notice.blocks?.filter((b) => b.type !== 'actions').slice(0, -1),
      )
      expect(visible).not.toContain('kurumi schedule')
      expect(JSON.stringify(notice.blocks?.at(-1))).toContain('kurumi schedule show 1')

      press()
      await until('rewritten', () => dmUpdates().length === 1)
      expect(dmUpdates()[0]).toMatchObject({ channel: 'D1', ts: notice.ts })
      expect(dmUpdates()[0]!.text).toContain('止めました')
      expect(query('select state from schedules')).toEqual([{ state: 'paused' }])
      expect(query('select stopped_at from schedule_notices')[0]!['stopped_at']).not.toBeNull()

      const turns = query('select id from turns').length
      setClock(Date.now() + 61_000)
      await Bun.sleep(400)
      expect(query('select id from occurrences')).toEqual([])
      expect(query('select id from turns')).toHaveLength(turns)
    },
    slow,
  )

  test(
    'is not stopped by a press from someone else, who is told so only, from another message, or with a forged value',
    async () => {
      await start()
      h.slack.send(mention('1.1', 'U2'))
      await until('notice recorded', () => noticeRecorded().length === 1)

      press('U2')
      await until('refused', () => h.slack.ephemerals.length === 1)
      expect(h.slack.ephemerals[0]).toMatchObject({ channel: 'D1', user: 'U2' })
      press('U1', { messageTs: '999.999' })
      press('U1', { channel: 'D2' })
      const post = dmNotice('schedule:stop')!
      h.slack.sendAction({
        user: 'U1',
        actionId: 'schedule:stop',
        value: 'schedule:notice:2',
        channel: post.channel,
        messageTs: post.ts,
      })
      await Bun.sleep(400)
      expect(query('select state from schedules')).toEqual([{ state: 'active' }])
      expect(dmUpdates()).toEqual([])

      press()
      await until('stopped', () => dmUpdates().length === 1)
      press()
      await Bun.sleep(200)
      expect(dmUpdates()).toHaveLength(1)
    },
    slow,
  )

  test(
    'is told to the user after the Host starts again when the DM post failed',
    async () => {
      h.slack.notInChannel.add('U1')
      const { host } = await start()
      h.slack.send(mention('1.1', 'U2'))
      await until('registered', () => query('select id from schedule_notices').length === 1)
      await Bun.sleep(300)
      expect(dmNotice('schedule:stop')).toBeUndefined()
      host.kill(9)
      await host.exited

      h.slack.notInChannel.delete('U1')
      serveHost()
      await until('posted at startup', () => dmNotice('schedule:stop') !== undefined)
      await until('notice recorded', () => noticeRecorded().length === 1)
    },
    slow,
  )

  test(
    'is refused over the limit with the reason, and the limit follows kurumi agent set without a restart',
    async () => {
      await start([turn, turn, turn], ['--schedule-limit', '1'])
      h.slack.send(mention('1.1', 'U2'))
      await until('first turn', () => completedTurns() === 1)
      h.slack.send(mention('2.1', 'U2'))
      await until('second turn', () => completedTurns() === 2)
      expect(query('select id from schedules')).toHaveLength(1)
      expect(query('select id from schedule_notices')).toHaveLength(1)

      expect(
        (await h.run(['agent', 'set', '--agent', 'kurumi', '--schedule-limit', '2'])).code,
      ).toBe(0)
      h.slack.send(mention('3.1', 'U2'))
      await until('third turn', () => completedTurns() === 3)
      expect(query('select id from schedules')).toHaveLength(2)
    },
    slow,
  )

  test(
    'ends at the expiry with a DM, and kurumi schedule extend makes it run again',
    async () => {
      const { setClock } = await start([turn], ['--schedule-days', '1'])
      h.slack.send(mention('1.1', 'U2'))
      await until('notice recorded', () => noticeRecorded().length === 1)

      setClock(Date.now() + 2 * day)
      await until(
        'ended',
        () => query("select id from schedules where end_reason = 'expired'").length === 1,
      )
      await until('expiry told', () => dmNotice('kurumi schedule extend 1') !== undefined)
      expect(query('select kind from schedule_notices order by id')).toEqual([
        { kind: 'registered' },
        { kind: 'expired' },
      ])
      expect(query("select id from occurrences where outcome = 'woke'")).toEqual([])

      setClock(Date.now())
      expect((await h.run(['schedule', 'extend', '1'])).out).toContain('extended schedule 1')
      expect(query('select state from schedules')).toEqual([{ state: 'active' }])
      setClock(Date.now() + 61_000)
      await until(
        'woke again',
        () => query("select id from occurrences where outcome = 'woke'").length >= 1,
      )
    },
    slow,
  )
})

const completedTurns = () => query("select id from turns where state = 'completed'").length
