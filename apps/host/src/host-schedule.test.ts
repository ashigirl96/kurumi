import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { lockSupported } from '@kurumi/home/lock'

import {
  closeHarness,
  createHome,
  dm,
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

const isCard = (p: { text: string }) => p.text.startsWith('予定: ')
const replies = () => h.slack.posts.filter((p) => !isCard(p))

const mention = (id: string, user: string) => ({
  type: 'events_api',
  envelope_id: id,
  payload: {
    event: {
      type: 'message',
      channel: 'C1',
      channel_type: 'channel',
      ts: `${id}.1`,
      text: `<@${h.slack.identity.botUserId}> こんにちは`,
      user,
    },
  },
})

const interruptedNotices = () => h.slack.posts.filter((p) => p.text === '作業を中断しました。')

const running = () => query("select id from turns where state = 'running'").length

const answeredOccurrences = () =>
  query(
    "select i.id from inbound_messages i join occurrences o on o.id = i.occurrence_id where o.outcome = 'woke' and i.outcome = 'answered'",
  ).length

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
    await until('first reply', () => replies().length === 1)

    const added = await h.run([
      'schedule',
      'add',
      '--conversation',
      'D1',
      '--thread',
      '1.1',
      '--request',
      '朝の要約',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    expect(added.code).toBe(0)
    setClock(Date.now() + 61_000)
    await until('woken', () => replies().length === 2)
    setClock(Date.now() + 122_000)
    await until('woken again', () => replies().length === 3)

    expect(
      replies()
        .slice(1)
        .map((p) => [p.channel, p.thread_ts, p.text]),
    ).toEqual([
      ['D1', '1.1', '返事'],
      ['D1', '1.1', '返事'],
    ])
    await until('an occurrence answered', () => answeredOccurrences() > 0)
    const runs = await h.run(['schedule', 'runs', '1'])
    expect(runs.out).toContain('woke\tanswered')
  })

  test('switching to new-post posts only the answer as a new main-stream post each time, and a reply in its thread continues there', async () => {
    await setupBase()
    await createHome()
    const clockFile = join(h.dir, 'schedule-clock')
    const setClock = (ms: number) => writeFileSync(clockFile, String(ms))
    setClock(Date.now())
    serveHost('reply', { schedule: { clockFile, intervalMs: 50 } })
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('first reply', () => replies().length === 1)

    await h.run([
      'schedule',
      'add',
      '--conversation',
      'D1',
      '--request',
      '朝の要約',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    expect((await h.run(['schedule', 'set', '1', '--delivery', 'new-post'])).code).toBe(0)
    setClock(Date.now() + 61_000)
    await until('first occurrence answered', () => answeredOccurrences() === 1)
    setClock(Date.now() + 122_000)
    await until('second occurrence answered', () => answeredOccurrences() === 2)
    await until('both answers posted', () => replies().length >= 3)

    expect(replies().filter((p) => p.text.includes('朝の要約'))).toEqual([])
    const [answer1, answer2] = replies().slice(1)
    expect([answer1, answer2].map((p) => [p?.channel, p?.thread_ts, p?.text])).toEqual([
      ['D1', undefined, '返事'],
      ['D1', undefined, '返事'],
    ])
    const reply = dm('e2', 'D1', '9.1')
    h.slack.send({
      ...reply,
      payload: { event: { ...reply.payload.event, thread_ts: answer1!.ts } },
    })
    await until('reply in the thread', () => replies().length === 4)
    expect(replies()[3]).toMatchObject({ channel: 'D1', thread_ts: answer1!.ts, text: '返事' })
    expect(
      query(
        `select c.thread_root as root, count(s.id) as n from conversations c join sessions s on s.conversation_id = c.id where c.thread_root in ('${answer1!.ts}', '${answer2!.ts}') group by c.id order by c.id`,
      ),
    ).toEqual([
      { root: answer1!.ts, n: 1 },
      { root: answer2!.ts, n: 1 },
    ])
    expect(
      query(
        "select c.thread_root as root from inbound_messages i join conversations c on c.id = i.conversation_id where i.platform_message_id = '9.1'",
      ),
    ).toEqual([{ root: answer1!.ts }])
  })

  test('a new-post answer split into parts posts only the first part to the main stream and the rest in its thread', async () => {
    const longAnswer = Array.from({ length: 600 }, (_, i) => `row ${i}`).join('\n')
    const setClock = await startWithClock([
      [{ kind: 'say', text: '返事' }],
      [{ kind: 'say', text: longAnswer }],
    ])
    await h.run([
      'schedule',
      'add',
      '--conversation',
      'D1',
      '--request',
      '朝の要約',
      '--summary',
      '要約',
      '--cron',
      '* * * * *',
    ])
    expect((await h.run(['schedule', 'set', '1', '--delivery', 'new-post'])).code).toBe(0)
    setClock(Date.now() + 61_000)
    await until('occurrence answered', () => answeredOccurrences() === 1)
    await until(
      'answer delivered',
      () =>
        query(
          "select id from outbound_messages where kind = 'final' and state = 'delivered' and body like 'row 0%'",
        ).length === 1,
    )

    const parts = replies().slice(1)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.at(-1)?.text).toContain('row 599')
    expect(parts.map((p) => p.thread_ts)).toEqual([
      undefined,
      ...parts.slice(1).map(() => parts[0]!.ts),
    ])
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
          '--summary',
          '要約',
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
          '--summary',
          '要約',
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
            '--summary',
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

const cardPost = () => h.slack.posts.find(isCard)

const blocksText = (post: { blocks?: unknown } | undefined) => JSON.stringify(post?.blocks ?? [])

const delivery = () => query('select delivery, revision from schedules')

const press = (actionId: string, overrides: Record<string, string> = {}) => {
  const post = cardPost()!
  h.slack.sendAction({
    user: 'U1',
    actionId,
    value: 'schedule:1',
    channel: post.channel,
    messageTs: post.ts,
    ...overrides,
  })
}

const addCard = async (conversation: string) => {
  const added = await h.run([
    'schedule',
    'add',
    '--conversation',
    conversation,
    '--request',
    '朝の要約',
    '--summary',
    '朝の要約をお知らせします',
    '--cron',
    '0 9 * * *',
  ])
  expect(added.code).toBe(0)
  await until('card', () => cardPost() !== undefined)
  // 押下は送信の記録の ts と照らすので、Host が投稿の ts を書き終えるまで待つ。
  await until(
    'card recorded',
    () =>
      query(
        "select 1 from outbound_posts p join outbound_messages o on o.id = p.outbound_id where o.kind = 'schedule'",
      ).length === 1,
  )
}

/** ボタンは DM に出ないので、timeline 型の部屋に登録する */
const startWithCardInTimelineRoom = async () => {
  await setupBase()
  await createHome()
  expect((await h.run(['access', 'set', '--conversation', 'C1', '--access', 'user'])).code).toBe(0)
  expect((await h.run(['style', 'set', '--conversation', 'C1', '--style', 'timeline'])).code).toBe(
    0,
  )
  const host = serveHost()
  await until('connected', () => h.slack.openConnections() === 1)
  await addCard('C1')
  return host
}

// Host を起こして CLI を流すので、負荷のある CI や並列の試験では既定の 5 秒に収まらないことがある。
const slow = 20_000

describe.skipIf(!lockSupported)('the card of a schedule', () => {
  test(
    'registering from the CLI posts one card with the summary, the rule in words and the switch button',
    async () => {
      await startWithCardInTimelineRoom()
      const post = cardPost()!
      expect(post.channel).toBe('C1')
      const text = blocksText(post)
      expect(text).toContain('朝の要約をお知らせします')
      expect(text).toContain('毎日 9:00')
      expect(text).not.toContain('次の予定')
      expect(text).toContain('チャンネルに新しく投稿する')
      expect(text).toContain('"action_id":"schedule:new-post"')
      expect(text).toContain('"value":"schedule:1"')
      expect(text).not.toMatch(/0 9 \* \* \*|今日|明日/)
      expect(h.slack.posts).toHaveLength(1)
    },
    slow,
  )

  test(
    'a card in a DM has no switch button',
    async () => {
      await setupBase()
      await createHome()
      serveHost()
      await until('connected', () => h.slack.openConnections() === 1)
      h.slack.send(dm('e1', 'D1', '1.1'))
      await until('first reply', () => h.slack.posts.length === 1)
      await addCard('D1')
      expect(blocksText(cardPost())).not.toContain('"button"')
    },
    slow,
  )

  test(
    'the user pressing the button switches the delivery, rewrites the card and turns the button around',
    async () => {
      await startWithCardInTimelineRoom()
      press('schedule:new-post')
      await until('rewritten', () => h.slack.updates.length === 1)
      expect(delivery()).toEqual([{ delivery: 'new-post', revision: 1 }])
      const update = h.slack.updates[0]!
      expect([update.channel, update.ts]).toEqual([cardPost()!.channel, cardPost()!.ts])
      expect(blocksText(update)).toContain('このスレッドに返信する')
      expect(blocksText(update)).toContain('"action_id":"schedule:here"')
      expect(h.slack.posts.filter(isCard)).toHaveLength(1)

      press('schedule:here')
      await until('switched back', () => h.slack.updates.length === 2)
      expect(delivery()).toEqual([{ delivery: 'here', revision: 2 }])
      expect(blocksText(h.slack.updates[1])).toContain('チャンネルに新しく投稿する')
    },
    slow,
  )

  test(
    'a second press of the same button, a press from a post without the card and a forged value change nothing',
    async () => {
      await startWithCardInTimelineRoom()
      press('schedule:new-post')
      await until('rewritten', () => h.slack.updates.length === 1)
      h.slack.send(mention('e2', 'U1'))
      await until('a reply without the card', () => h.slack.posts.length === 2)
      const reply = h.slack.posts.find((p) => !isCard(p))!

      press('schedule:new-post')
      press('schedule:new-post', { messageTs: reply.ts })
      press('schedule:new-post', { messageTs: '999.999' })
      press('schedule:new-post', { channel: 'D2' })
      press('schedule:here', { value: 'schedule:2' })
      press('schedule:here', { value: 'schedule:1; drop' })
      press('schedule:other')
      h.slack.send(mention('e3', 'U1'))
      await until('later event handled', () => h.slack.posts.length > 2)
      await Bun.sleep(200)

      expect(delivery()).toEqual([{ delivery: 'new-post', revision: 1 }])
      expect(h.slack.updates).toHaveLength(1)
      expect(h.slack.ephemerals).toEqual([])
    },
    slow,
  )

  test(
    'a person who is not the user is refused with a message only they see, and nothing changes',
    async () => {
      await startWithCardInTimelineRoom()
      press('schedule:new-post', { user: 'U2' })
      await until('refused', () => h.slack.ephemerals.length === 1)
      expect(h.slack.ephemerals[0]).toMatchObject({ channel: 'C1', user: 'U2' })
      expect(delivery()).toEqual([{ delivery: 'here', revision: 0 }])
      expect(h.slack.updates).toEqual([])
    },
    slow,
  )

  test(
    'changing, pausing and removing from the CLI rewrite the card without restarting the Host',
    async () => {
      await startWithCardInTimelineRoom()
      expect((await h.run(['schedule', 'set', '1', '--delivery', 'new-post'])).code).toBe(0)
      await until('rewritten', () => h.slack.updates.length === 1)
      expect(blocksText(h.slack.updates[0])).toContain('このスレッドに返信する')
      expect((await h.run(['schedule', 'pause', '1'])).code).toBe(0)
      await until('paused', () => h.slack.updates.length === 2)
      expect(blocksText(h.slack.updates[1])).toContain('一時停止中')
      expect((await h.run(['schedule', 'remove', '1'])).code).toBe(0)
      await until('removed', () => h.slack.updates.length === 3)
      const removed = blocksText(h.slack.updates[2])
      expect(removed).toContain('取り消し')
      expect(removed).not.toContain('"button"')
      expect(removed).not.toContain('次の予定')
      expect(h.slack.posts).toHaveLength(1)
    },
    slow,
  )

  test(
    'a rewrite queued while the Host is down is posted after it comes back',
    async () => {
      const host = await startWithCardInTimelineRoom()
      host.kill(9)
      await host.exited
      expect((await h.run(['schedule', 'set', '1', '--delivery', 'new-post'])).code).toBe(0)
      expect(h.slack.updates).toEqual([])
      serveHost()
      await until('rewritten', () => h.slack.updates.length === 1)
      expect(blocksText(h.slack.updates[0])).toContain('このスレッドに返信する')
    },
    slow,
  )
})

const createStep = {
  kind: 'tool',
  name: 'mcp__kurumi__schedule_create',
  input: {
    request: '朝の要約',
    summary: '朝の要約をお知らせします',
    rule: { kind: 'cron', expression: '0 9 * * *' },
    registrant: 'UEVIL',
    conversationId: 99,
  },
} as const

describe.skipIf(!lockSupported)(
  'a schedule the agent creates in a conversation on a running Host',
  () => {
    test(
      'is registered for the user in that conversation whatever the tool input says, and the reply carries the card in one post',
      async () => {
        await setupBase()
        await createHome()
        serveHost('reply', { steps: [[createStep, { kind: 'say', text: '登録しました' }]] })
        await until('connected', () => h.slack.openConnections() === 1)
        h.slack.send(dm('e1', 'D1', '1.1'))
        await until(
          'every outbound message delivered',
          () =>
            query("select 1 from outbound_messages where kind = 'final' and state = 'delivered'")
              .length === 1 &&
            query("select 1 from outbound_messages where state != 'delivered'").length === 0,
        )
        expect(query("select 1 from outbound_messages where kind = 'schedule'")).toEqual([])
        expect(h.slack.posts).toHaveLength(1)
        const [post] = h.slack.posts
        expect(post?.text).toBe('登録しました')
        expect(blocksText(post)).toContain('登録しました')
        expect(blocksText(post)).toContain('朝の要約をお知らせします')
        expect(blocksText(post)).toContain('毎日 9:00')
        const rows = query(
          'select s.registrant, s.registered_in, s.conversation_id, c.room from schedules s join conversations c on c.id = s.conversation_id',
        )
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ registrant: 'U1', room: 'D1' })
        expect(rows[0]!['registered_in']).toBe(rows[0]!['conversation_id'])
      },
      slow,
    )

    test(
      'is refused in the turn an occurrence wakes, and no schedule is added',
      async () => {
        const setClock = await startWithClock([
          [{ kind: 'say', text: '返事' }],
          [createStep, { kind: 'say', text: '返事' }],
        ])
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
              '毎分',
              '--summary',
              '要約',
              '--cron',
              '* * * * *',
            ])
          ).code,
        ).toBe(0)
        setClock(Date.now() + 61_000)
        await until('occurrence answered', () => replies().length === 2)
        expect(query('select id from schedules')).toHaveLength(1)
      },
      slow,
    )
  },
)
