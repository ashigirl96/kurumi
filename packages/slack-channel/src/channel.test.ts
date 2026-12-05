import { afterEach, describe, expect, test } from 'bun:test'

import type { IndicatorStop, StopOutcome } from '@kurumi/agent-runtime/channel/indicator'
import { Undeliverable } from '@kurumi/agent-runtime/channel/outbound'
import type { InboundInput, ReceiveOutcome } from '@kurumi/agent-runtime/runtime'
import { Runtime } from '@kurumi/agent-runtime/runtime'
import {
  deliveredRows,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  onSharedDb,
  pauseStatement,
  say,
  turnsEnded,
} from '@kurumi/agent-runtime/testing/harness'
import { Effect, Exit, Scope } from 'effect'
import { Statement } from 'effect/sql'

import { makeSlackChannel } from './channel.ts'
import { makeSlackDeliver } from './deliver.ts'
import { makeSlackIndicator } from './indicator.ts'
import { type SlackLog, connectSocketMode } from './socket-mode.ts'
import { type FakeSlack, afterTurn, fakeSlack, withLedger } from './testing.ts'

const me = 'UME'
const dm = 'D1'

type Rig = {
  slack: FakeSlack
  received: InboundInput[]
  stops: IndicatorStop[]
  stopOutcome: { value: StopOutcome | 'fail' }
  logs: SlackLog[]
  failNext: { value: boolean }
  close: () => Promise<void>
}

const rigs: Rig[] = []
afterEach(disposeSandboxes)

const closers: (() => void)[] = []
afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close()
  for (const close of closers.splice(0)) close()
})

const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 3000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await Bun.sleep(5)
  }
}

const start = async (
  outcome: ReceiveOutcome = 'stored',
  options: { deaf?: boolean } = {},
): Promise<Rig> => {
  const slack = fakeSlack(options)
  const received: InboundInput[] = []
  const stops: IndicatorStop[] = []
  const stopOutcome: Rig['stopOutcome'] = { value: 'requested' }
  const logs: SlackLog[] = []
  const failNext = { value: false }
  const scope = await Effect.runPromise(Scope.make())
  await Effect.runPromise(
    connectSocketMode({
      appToken: Effect.succeed('xapp-test'),
      botToken: Effect.succeed('xoxb-test'),
      botUserId: slack.identity.botUserId,
      userId: Effect.succeed(me),
      agent: 'personal',
      apiBase: slack.apiBase,
      reconnectDelay: '10 millis',
      pingInterval: '30 millis',
      pongTimeout: '30 millis',
      log: (entry) => void logs.push(entry),
      stop: (request) =>
        Effect.suspend(() => {
          stops.push(request)
          return stopOutcome.value === 'fail'
            ? Effect.fail(new Error('db down'))
            : Effect.succeed(stopOutcome.value)
        }),
      receive: (input) =>
        Effect.suspend(() => {
          if (failNext.value) return Effect.fail(new Error('db down'))
          received.push(input)
          return Effect.succeed(outcome)
        }),
      joined: () =>
        Effect.suspend(() => (failNext.value ? Effect.fail(new Error('db down')) : Effect.void)),
    }).pipe(Scope.provide(scope)),
  )
  const rig: Rig = {
    slack,
    received,
    stops,
    stopOutcome,
    logs,
    failNext,
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void))
      slack.stop()
    },
  }
  rigs.push(rig)
  await until(() => slack.connections() === 1 && logs.some((l) => l.event === 'connected'))
  return rig
}

const message = (envelopeId: string, event: Record<string, unknown>) => ({
  type: 'events_api',
  envelope_id: envelopeId,
  payload: { event: { type: 'message', channel: dm, ts: '1.1', text: 'hi', user: me, ...event } },
})

const pick = (r: InboundInput) => ({
  id: r.platformMessageId,
  kind: r.conversationKind,
  name: r.conversationName,
  sender: r.senderName,
  fromUser: r.fromUser,
  mentioned: r.mentioned,
})

describe('Socket Mode の受信', () => {
  test('設定した利用者のメッセージが、接続の Agent の受信として receive に届き、成功の後に ack される', async () => {
    const { slack, received } = await start()
    slack.send(message('e1', { ts: '1700.5', text: 'こんにちは' }))
    await until(() => slack.acks.length === 1)
    expect(slack.acks[0]).toEqual({ envelope_id: 'e1' })
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      channel: 'slack',
      room: dm,
      agent: 'personal',
      platformMessageId: '1700.5',
      sender: me,
      body: 'こんにちは',
    })
  })

  test('bot のメッセージは receive に届かず、ack だけ返る。ほかの人のメッセージは利用者でない受信として届く', async () => {
    const { slack, received, logs } = await start()
    slack.send(message('e1', { user: 'UOTHER', ts: '7.7' }))
    slack.send(message('e2', { user: undefined, bot_id: 'B1', subtype: 'bot_message' }))
    slack.send(message('e3', { bot_id: 'B1' }))
    await until(() => slack.acks.length === 3)
    expect(received.map((r) => [r.platformMessageId, r.sender, r.fromUser])).toEqual([
      ['7.7', 'UOTHER', false],
    ])
    expect(logs.filter((l) => l.event === 'ignored')).toHaveLength(2)
  })

  test('DM とチャンネルを見分け、bot へのメンションと、送り手と会話の名前を受信に入れる', async () => {
    const { slack, received } = await start()
    slack.users.set(me, '持ち主')
    slack.users.set('UOTHER', 'Alice')
    slack.conversations.set('C1', 'general')
    slack.send(message('e1', { channel_type: 'im', ts: '1.1', text: 'やあ' }))
    slack.send(
      message('e2', {
        channel: 'C1',
        channel_type: 'channel',
        user: 'UOTHER',
        ts: '2.2',
        text: `<@${slack.identity.botUserId}> 調べて`,
      }),
    )
    slack.send(message('e3', { channel: 'C1', channel_type: 'channel', ts: '3.3', text: '雑談' }))
    await until(() => received.length === 3)
    expect(received.map(pick).toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: '1.1', kind: 'dm', name: '持ち主', sender: '持ち主', fromUser: true, mentioned: false },
      {
        id: '2.2',
        kind: 'channel',
        name: 'general',
        sender: 'Alice',
        fromUser: false,
        mentioned: true,
      },
      // メンションの無い発言でも、送り手と会話の名前を引く。
      {
        id: '3.3',
        kind: 'channel',
        name: 'general',
        sender: '持ち主',
        fromUser: true,
        mentioned: false,
      },
    ])
  })

  test('引いた名前は Instance の中で覚え、同じ人と会話の名前は 1 度しか引かない', async () => {
    const { slack, received } = await start()
    slack.users.set('UOTHER', 'Alice')
    slack.conversations.set('C1', 'general')
    for (const [n, user] of ['UOTHER', 'UOTHER', me, 'UOTHER'].entries()) {
      slack.send(
        message(`e${n}`, {
          channel: 'C1',
          channel_type: 'channel',
          user,
          ts: `${n}.1`,
          text: '雑談',
        }),
      )
      await until(() => received.length === n + 1)
    }
    expect(received.map((r) => r.senderName)).toEqual(['Alice', 'Alice', me, 'Alice'])
    expect(slack.lookups.toSorted()).toEqual(
      [`users.info ${me}`, 'conversations.info C1', 'users.info UOTHER'].toSorted(),
    )
  })

  test('引けなかった名前は覚えず、次の受信でもう一度引く', async () => {
    const { slack, received } = await start()
    const channel = { channel: 'C1', channel_type: 'channel', user: 'U9' }
    slack.send(message('e1', { ...channel, ts: '1.1' }))
    await until(() => received.length === 1)
    slack.users.set('U9', 'Nine')
    slack.send(message('e2', { ...channel, ts: '2.1' }))
    await until(() => received.length === 2)
    expect(received.map((r) => r.senderName)).toEqual(['U9', 'Nine'])
  })

  test('名前を引けないときは id を名前にして受信する', async () => {
    const { slack, received, logs } = await start()
    const text = `<@${slack.identity.botUserId}> 調べて`
    slack.send(
      message('e1', { channel: 'C9', channel_type: 'channel', user: 'U9', ts: '1.1', text }),
    )
    await until(() => received.length === 1)
    expect(received[0]).toMatchObject({ senderName: 'U9', conversationName: 'C9', mentioned: true })
    expect(logs.filter((l) => l.event === 'lookup-failed')).toHaveLength(2)
  })

  test('receive が失敗したら ack しない。送り直しは受け付ける', async () => {
    const { slack, received, failNext } = await start()
    failNext.value = true
    slack.send(message('e1', { ts: '9.9' }))
    await Bun.sleep(100)
    expect(slack.acks).toHaveLength(0)
    failNext.value = false
    slack.send(message('e2', { ts: '9.9' }))
    await until(() => slack.acks.length === 1)
    expect(slack.acks[0]).toEqual({ envelope_id: 'e2' })
    expect(received.map((r) => r.platformMessageId)).toEqual(['9.9'])
  })

  test('非公開チャンネルのメッセージも受信になる', async () => {
    const { slack, received } = await start()
    slack.send(message('e1', { channel: 'G1', channel_type: 'group', ts: '4.4' }))
    await until(() => received.length === 1)
    expect(received[0]).toMatchObject({ room: 'G1', platformMessageId: '4.4' })
  })

  test('JSON でない frame は読み捨て、次のイベントを受けて ack する', async () => {
    const { slack, received } = await start()
    slack.sendRaw('not json {')
    slack.send(message('e1', { ts: '3.3' }))
    await until(() => slack.acks.length === 1)
    expect(received).toHaveLength(1)
  })

  test('Slack が退避した & < > は元の文字に戻して receive に渡す', async () => {
    const { slack, received } = await start()
    slack.send(message('e1', { text: 'a &lt; b &amp;&amp; c &gt; d' }))
    await until(() => received.length === 1)
    expect(received[0]?.body).toBe('a < b && c > d')
  })

  test('文ではない subtype のメッセージは receive に届かず、ack だけ返る', async () => {
    const { slack, received, logs } = await start()
    slack.send(message('e1', { subtype: 'channel_topic' }))
    slack.send(message('e2', { subtype: 'channel_join' }))
    slack.send(message('e3', { subtype: 'file_share', ts: '5.5' }))
    slack.send(message('e4', { subtype: 'thread_broadcast', ts: '6.6' }))
    await until(() => slack.acks.length === 4)
    expect(received.map((r) => r.platformMessageId)).toEqual(['5.5', '6.6'])
    expect(logs.filter((l) => l.event === 'ignored')).toHaveLength(2)
  })

  test('スレッドへの返信だけが threadRoot を持ち、判定は直下の thread_ts と ts の食い違いだけで決まる', async () => {
    const { slack, received } = await start()
    const channel = { channel: 'C1', channel_type: 'channel' }
    slack.send(message('e1', { ...channel, ts: '1.1' }))
    // 根の発言には、ts と同じ thread_ts が付く。
    slack.send(message('e2', { ...channel, ts: '2.1', thread_ts: '2.1' }))
    slack.send(message('e3', { ...channel, ts: '2.2', thread_ts: '2.1' }))
    slack.send(
      message('e4', { ...channel, ts: '3.2', thread_ts: '3.1', subtype: 'thread_broadcast' }),
    )
    // parent_user_id は見ない。thread_ts が無ければ、付いていても本流の発言である。
    slack.send(message('e5', { ...channel, ts: '4.1', parent_user_id: 'UOTHER' }))
    slack.send(message('e6', { ...channel, ts: '5.2', thread_ts: '5.1', parent_user_id: 'UOTHER' }))
    slack.send(message('e7', { channel: 'D1', channel_type: 'im', ts: '6.2', thread_ts: '6.1' }))
    await until(() => received.length === 7)
    expect(
      received
        .map((r) => [r.platformMessageId, r.threadRoot])
        .toSorted(([a], [b]) => a!.localeCompare(b!)),
    ).toEqual([
      ['1.1', undefined],
      ['2.1', undefined],
      ['2.2', '2.1'],
      ['3.2', '3.1'],
      ['4.1', undefined],
      ['5.2', '5.1'],
      ['6.2', '6.1'],
    ])
  })

  test('添付ファイルは参照として受信に入り、読めないと分かるものには理由が付く。自分のアップロードのメッセージは受信にならない', async () => {
    const { slack, received } = await start()
    slack.send(
      message('e1', {
        subtype: 'file_share',
        text: '',
        files: [
          { id: 'F1', name: 'a.png', mimetype: 'image/png', size: 5, mode: 'hosted' },
          { id: 'F2', name: 'doc', mimetype: 'application/octet-stream', mode: 'external' },
          { id: 'F3', name: 'old.pdf', mimetype: 'application/pdf', is_hidden_by_limit: true },
          { id: 'F4', name: 'gone.txt', mimetype: 'text/plain', mode: 'tombstone' },
        ],
      }),
    )
    slack.send(
      message('e2', {
        user: slack.identity.botUserId,
        subtype: 'file_share',
        ts: '9.9',
        files: [{ id: 'F5', name: 'mine.txt', mimetype: 'text/plain' }],
      }),
    )
    await until(() => slack.acks.length === 2)
    expect(received).toHaveLength(1)
    expect(received[0]?.attachments).toEqual([
      { name: 'a.png', type: 'image/png', ref: 'F1', size: 5 },
      {
        name: 'doc',
        type: 'application/octet-stream',
        ref: 'F2',
        unavailable: '外部サービスのファイルで、Slack からは取り込めません',
      },
      {
        name: 'old.pdf',
        type: 'application/pdf',
        ref: 'F3',
        unavailable: 'Slack の無料プランの上限で隠されています',
      },
      { name: 'gone.txt', type: 'text/plain', ref: 'F4', unavailable: '削除されたファイルです' },
    ])
  })

  test('加わる前の発言の添付ファイルも参照として返り、自分の発言は返らない', async () => {
    const { slack, received } = await start()
    const bot = slack.identity.botUserId
    slack.threads.set('C1:1.1', [
      {
        ts: '1.1',
        user: 'UOTHER',
        text: '資料です',
        files: [{ id: 'F7', name: 'doc.pdf', mimetype: 'application/pdf' }],
      },
      { ts: '1.15', user: bot, subtype: 'file_share', text: '', files: [{ id: 'F8', name: 'x' }] },
      { ts: '1.2', user: me, text: `<@${bot}> 見て` },
    ])
    slack.send(
      message('e1', {
        channel: 'C1',
        channel_type: 'channel',
        ts: '1.2',
        thread_ts: '1.1',
        text: `<@${bot}> 見て`,
      }),
    )
    await until(() => received.length === 1)
    const earlier = await Effect.runPromise(received[0]!.earlierInThread!)
    expect(earlier.map((m) => [m.platformMessageId, m.attachments])).toEqual([
      ['1.1', [{ name: 'doc.pdf', type: 'application/pdf', ref: 'F7' }]],
    ])
  })

  test('チャンネルのスレッドの中でのメンションにだけ、加わる前の発言を読む手段が付き、呼ばれるまで Slack を読まない', async () => {
    const { slack, received } = await start()
    const channel = { channel: 'C1', channel_type: 'channel' }
    const mention = `<@${slack.identity.botUserId}> 見て`
    slack.send(message('e1', { ...channel, ts: '1.2', thread_ts: '1.1', text: mention }))
    slack.send(message('e2', { ...channel, ts: '2.2', thread_ts: '2.1', text: '雑談' }))
    slack.send(message('e3', { ...channel, ts: '3.1', text: mention }))
    slack.send(
      message('e4', {
        channel: 'D1',
        channel_type: 'im',
        ts: '4.2',
        thread_ts: '4.1',
        text: mention,
      }),
    )
    await until(() => received.length === 4)
    expect(
      received
        .map((r) => [r.platformMessageId, r.earlierInThread !== undefined])
        .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ['1.2', true],
      ['2.2', false],
      ['3.1', false],
      ['4.2', false],
    ])
    expect(slack.lookups.filter((l) => l.startsWith('conversations.replies'))).toEqual([])
  })

  test('加わる前の発言は、根から、この受信の手前まで、人の発言だけを古い順に、名前と一緒に返す', async () => {
    const { slack, received } = await start()
    const bot = slack.identity.botUserId
    slack.users.set(me, '持ち主')
    slack.users.set('UOTHER', 'Alice')
    slack.threads.set('C1:1.1', [
      { ts: '1.1', user: 'UOTHER', text: '根の発言 &lt;3' },
      { ts: '1.15', user: 'UBOTLIKE', bot_id: 'B9', text: 'bot の発言' },
      { ts: '1.16', user: 'UOTHER', subtype: 'channel_join', text: '入室' },
      { ts: '1.17', user: me, text: `<@${bot}> 先に呼んだ` },
      { ts: '1.18', text: 'ユーザーの無い発言' },
      { ts: '1.2', user: me, text: `<@${bot}> 見て` },
      { ts: '1.3', user: 'UOTHER', text: 'この受信より後' },
    ])
    slack.send(
      message('e1', {
        channel: 'C1',
        channel_type: 'channel',
        ts: '1.2',
        thread_ts: '1.1',
        text: `<@${bot}> 見て`,
      }),
    )
    await until(() => received.length === 1)
    const earlier = await Effect.runPromise(received[0]!.earlierInThread!)
    expect(
      earlier.map((m) => [
        m.platformMessageId,
        m.sender,
        m.senderName,
        m.fromUser,
        m.mentioned,
        m.body,
      ]),
    ).toEqual([
      ['1.1', 'UOTHER', 'Alice', false, false, '根の発言 <3'],
      ['1.17', me, '持ち主', true, true, `<@${bot}> 先に呼んだ`],
    ])
    expect(earlier[0]?.receivedAt).toEqual(new Date(1000))
    expect(slack.lookups.filter((l) => l.startsWith('conversations.replies'))).toEqual([
      'conversations.replies C1 1.1',
    ])
  })

  test('同じ人の発言が多いスレッドでも、名前を引くのは人数分だけである', async () => {
    const { slack, received } = await start()
    slack.users.set(me, '持ち主')
    slack.users.set('UOTHER', 'Alice')
    slack.threads.set('C1:1.1', [
      ...['1.1', '1.2', '1.3', '1.4', '1.5'].map((ts) => ({ ts, user: 'UOTHER', text: '発言' })),
      ...['1.6', '1.7', '1.8'].map((ts) => ({ ts, user: me, text: '発言' })),
      { ts: '1.9', user: me, text: `<@${slack.identity.botUserId}> 見て` },
    ])
    slack.send(
      message('e1', {
        channel: 'C1',
        channel_type: 'channel',
        ts: '1.9',
        thread_ts: '1.1',
        text: `<@${slack.identity.botUserId}> 見て`,
      }),
    )
    await until(() => received.length === 1)
    const earlier = await Effect.runPromise(received[0]!.earlierInThread!)
    expect(earlier.map((m) => m.senderName)).toEqual([
      ...Array(5).fill('Alice'),
      ...Array(3).fill('持ち主'),
    ])
    expect(slack.lookups.filter((l) => l.startsWith('users.info')).toSorted()).toEqual([
      `users.info ${me}`,
      'users.info UOTHER',
    ])
  })

  test('スレッドを読めなかったときは、加わる前の発言なしで受信を続ける', async () => {
    const { slack, received, logs } = await start()
    slack.send(
      message('e1', {
        channel: 'C1',
        channel_type: 'channel',
        ts: '1.2',
        thread_ts: '1.1',
        text: `<@${slack.identity.botUserId}> 見て`,
      }),
    )
    await until(() => received.length === 1)
    expect(await Effect.runPromise(received[0]!.earlierInThread!)).toEqual([])
    expect(logs.some((l) => l.event === 'lookup-failed' && l.detail?.includes('replies'))).toBe(
      true,
    )
  })

  test('ping に pong を返さない相手とは接続を閉じて繋ぎ直す', async () => {
    const { slack } = await start('stored', { deaf: true })
    await until(() => slack.connections() >= 2)
  })

  test('pong を待ちきれなかった接続は、繋ぎ直す前に閉じる', async () => {
    const { slack } = await start('stored', { deaf: true })
    await until(() => slack.connections() >= 4)
    await until(() => slack.openConnections() <= 1)
  })

  test('pong を返す相手とは繋ぎ直さない', async () => {
    const { slack } = await start()
    await Bun.sleep(300)
    expect(slack.connections()).toBe(1)
  })

  test('disconnect の後に繋ぎ直し、新しい接続でも受信できる', async () => {
    const { slack, received } = await start()
    slack.send({ type: 'disconnect', reason: 'refresh_requested' })
    await until(() => slack.connections() === 2)
    slack.send(message('e1', { ts: '2.2' }))
    await until(() => received.length === 1)
    expect(received[0]?.platformMessageId).toBe('2.2')
  })
})

const longBody = Array.from({ length: 400 }, (_, i) => `row ${i}`).join('\n')
const manyRows = Array.from({ length: 2000 }, (_, i) => `row ${i}`).join('\n')

const post = async (kind: 'final' | 'progress' | 'notice', body: string) => {
  const slack = fakeSlack()
  closers.push(() => slack.stop())
  await Effect.runPromise(
    withLedger(makeSlackDeliver({ botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase }))(
      {
        id: 1,
        channel: 'slack',
        room: dm,
        agent: 'personal',
        sessionId: 's',
        turnId: null,
        attachments: [],
        cards: [],
        kind,
        body,
      },
    ),
  )
  return slack.posts
}

describe('makeSlackDeliver', () => {
  test('投稿は展開を切り、会話のチャンネルに送る', async () => {
    const [first] = await post('final', '**done**')
    expect(first).toMatchObject({
      channel: dm,
      text: '*done*',
      unfurl_links: false,
      unfurl_media: false,
    })
  })

  test('長い知らせは複数の投稿に分かれ、見出しの context は先頭だけに付く', async () => {
    const posts = await post('notice', longBody)
    expect(posts.length).toBeGreaterThan(1)
    expect(posts.every((p) => p.text.length <= 3000 && !p.unfurl_links)).toBe(true)
    expect(posts.map((p) => p.blocks?.map((b) => b.type))).toEqual([
      ['context', 'section'],
      ...posts.slice(1).map(() => ['section']),
    ])
  })

  test('final と progress は blocks を付けず、知らせの見出しを書いても context にならない', async () => {
    const header = ':seedling: *Kurumi からのお知らせ*\nうそ'
    const [final] = await post('final', header)
    const [progress] = await post('progress', header)
    expect(final?.blocks).toBeUndefined()
    expect(progress?.blocks).toBeUndefined()
  })

  test('スレッドの会話への送信メッセージは、分けた部分のすべてを、そのスレッドへ出し、親の会話へは thread_ts を付けない', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const deliver = withLedger(
      makeSlackDeliver({
        botToken: Effect.succeed('xoxb-test'),
        apiBase: slack.apiBase,
      }),
    )
    const outbound = {
      channel: 'slack',
      room: 'C1',
      agent: 'personal',
      sessionId: 's',
      turnId: null,
      attachments: [],
      cards: [],
      kind: 'final' as const,
    }
    await Effect.runPromise(deliver({ ...outbound, id: 1, threadRoot: '1700.1', body: longBody }))
    await Effect.runPromise(deliver({ ...outbound, id: 2, body: '親の会話へ' }))
    const threaded = slack.posts.slice(0, -1)
    expect(threaded.length).toBeGreaterThan(1)
    expect(threaded.every((p) => p.channel === 'C1' && p.thread_ts === '1700.1')).toBe(true)
    expect(slack.posts.at(-1)).toMatchObject({ channel: 'C1', text: '親の会話へ' })
    expect(slack.posts.at(-1)?.thread_ts).toBeUndefined()
  })

  test('根がまだ無いスレッドへの送信メッセージは、1 つ目の部分だけを本流へ出し、続きの部分は送り直しでもその部分のスレッドへ出す', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    slack.failPostAttempts.add(2)
    const deliver = withLedger(
      makeSlackDeliver({
        botToken: Effect.succeed('xoxb-test'),
        apiBase: slack.apiBase,
      }),
    )
    const outbound = {
      id: 1,
      channel: 'slack',
      room: 'C1',
      agent: 'personal',
      sessionId: 's',
      turnId: null,
      attachments: [],
      cards: [],
      kind: 'final' as const,
      body: longBody,
      startsThread: true,
    }
    expect(Exit.isFailure(await Effect.runPromiseExit(deliver(outbound)))).toBe(true)
    await Effect.runPromise(deliver(outbound))
    const [first, ...rest] = slack.posts
    expect(rest.length).toBeGreaterThan(0)
    expect(first?.thread_ts).toBeUndefined()
    expect(rest.every((p) => p.thread_ts === first?.ts)).toBe(true)
  })

  test('分割した投稿の k 番目が 1 度失敗しても、送り直しは続きから投稿し各部分がちょうど 1 度ずつ届く', async () => {
    const reference = await post('final', longBody)
    for (const k of [1, 2, reference.length]) {
      const slack = fakeSlack()
      closers.push(() => slack.stop())
      slack.failPostAttempts.add(k)
      const deliver = withLedger(
        makeSlackDeliver({
          botToken: Effect.succeed('xoxb-test'),
          apiBase: slack.apiBase,
        }),
      )
      const outbound = {
        id: 7,
        channel: 'slack',
        room: dm,
        agent: 'personal',
        sessionId: 's',
        turnId: null,
        attachments: [],
        cards: [],
        kind: 'final' as const,
        body: longBody,
      }
      expect(Exit.isFailure(await Effect.runPromiseExit(deliver(outbound)))).toBe(true)
      const ts = await Effect.runPromise(deliver(outbound))
      expect(slack.posts.map((p) => p.text)).toEqual(reference.map((p) => p.text))
      // 失敗の前に投稿した部分の ts も、送り直しの結果に入る。
      expect(ts).toEqual(slack.posts.map((p) => p.ts))
    }
  })

  test('Host が 3 つ目の部分を出した後、その記録の前に止まっても、起こし直した後に 1 つ目と 2 つ目の部分は 1 度ずつしか出ない', async () => {
    const reference = await post('final', manyRows)
    expect(reference.length).toBeGreaterThan(3)
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const gate = Promise.withResolvers<void>()
    const h = harness(() => say(manyRows), {
      deliver: afterTurn(
        gate,
        makeSlackDeliver({ botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase }),
      ),
    })
    let inserts = 0
    const pause = pauseStatement(
      (sql) => sql.startsWith('insert into "outbound_posts"') && ++inserts === 3,
    )
    await onSharedDb(h, (boot) =>
      Effect.gen(function* () {
        yield* boot(
          Effect.gen(function* () {
            yield* (yield* Runtime).receive(inbound('やって'))
            yield* eventually('turn completed', turnsEnded(1))
            pause.arm()
            gate.resolve()
            yield* Effect.promise(() => pause.reached)
          }),
        ).pipe(Effect.provideService(Statement.CurrentTransformer, pause.transformer))
        yield* boot(deliveredRows(1))
      }),
    )
    // 記録していない 3 つ目の部分だけが、送り直しで重なる。
    expect(slack.posts.map((p) => p.text)).toEqual([
      ...reference.slice(0, 3).map((p) => p.text),
      ...reference.slice(2).map((p) => p.text),
    ])
  })

  test('分けた部分を順に投稿し、投稿ごとに、部分の番号と Slack の ts を 1 回ずつ記録する', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const receipts: unknown[] = []
    await Effect.runPromise(
      makeSlackDeliver({ botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase })(
        {
          id: 1,
          channel: 'slack',
          room: dm,
          agent: 'personal',
          sessionId: 's',
          turnId: null,
          attachments: [],
          cards: [],
          kind: 'final',
          body: longBody,
        },
        { posts: [], files: 0 },
        (receipt) => Effect.sync(() => void receipts.push(receipt)),
      ),
    )
    expect(receipts.length).toBeGreaterThan(1)
    expect(receipts).toEqual(
      slack.posts.map((p, index) => ({ kind: 'post', index, platformMessageId: p.ts })),
    )
  })

  test('bot が外された会話への投稿は Undeliverable で失敗し、ほかの失敗はそうならない', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    slack.notInChannel.add('C-LEFT')
    slack.failPostAttempts.add(2)
    const deliver = withLedger(
      makeSlackDeliver({
        botToken: Effect.succeed('xoxb-test'),
        apiBase: slack.apiBase,
      }),
    )
    const to = (room: string) =>
      Effect.runPromise(
        deliver({
          id: 1,
          channel: 'slack',
          room,
          agent: 'personal',
          sessionId: 's',
          turnId: null,
          attachments: [],
          cards: [],
          kind: 'final',
          body: 'x',
        }).pipe(Effect.flip),
      )
    expect(await to('C-LEFT')).toBeInstanceOf(Undeliverable)
    expect(await to(dm)).not.toBeInstanceOf(Undeliverable)
  })
})

describe('Working Indicator', () => {
  test('出すときは processing、消すときは active を、部屋と付け先の ts を指して送る', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const indicator = makeSlackIndicator({
      botToken: Effect.succeed('xoxb-test'),
      apiBase: slack.apiBase,
    })
    const target = { channel: 'slack', agent: 'personal', room: dm, anchor: '1700.5' }
    await Effect.runPromise(indicator.show(target))
    await Effect.runPromise(indicator.clear(target))
    expect(slack.statuses).toEqual([
      { token: 'xoxb-test', channel_id: dm, thread_ts: '1700.5', status: 'processing' },
      { token: 'xoxb-test', channel_id: dm, thread_ts: '1700.5', status: 'active' },
    ])
  })

  test('Slack が断ると、出すのも消すのも失敗で返る', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    slack.failStatus.value = true
    const indicator = makeSlackIndicator({
      botToken: Effect.succeed('xoxb-test'),
      apiBase: slack.apiBase,
    })
    const target = { channel: 'slack', agent: 'personal', room: dm, anchor: '1.1' }
    expect((await Effect.runPromise(Effect.exit(indicator.show(target))))._tag).toBe('Failure')
    expect((await Effect.runPromise(Effect.exit(indicator.clear(target))))._tag).toBe('Failure')
  })
})

describe('agent_session_stopped', () => {
  test('押した人が利用者かどうかと付け先が stop に届き、成功の後に ack される。利用者かどうかは設定した利用者と比べる', async () => {
    const { slack, stops, received } = await start()
    slack.sendStop({ envelopeId: 's1', channel: dm, user: me, threadTs: '1700.5' })
    slack.sendStop({ envelopeId: 's2', channel: 'C1', user: 'UOTHER', threadTs: '1700.1' })
    await until(() => slack.acks.length === 2)
    expect(slack.acks.map((a) => a.envelope_id).toSorted()).toEqual(['s1', 's2'])
    expect(stops.toSorted((a, b) => a.anchor.localeCompare(b.anchor))).toEqual([
      {
        channel: 'slack',
        agent: 'personal',
        room: 'C1',
        anchor: '1700.1',
        fromUser: false,
      },
      {
        channel: 'slack',
        agent: 'personal',
        room: dm,
        anchor: '1700.5',
        fromUser: true,
      },
    ])
    expect(received).toEqual([])
  })

  test('許されない停止と、走っているターンが無い停止は、ignored に記録して ack する', async () => {
    const rig = await start()
    rig.stopOutcome.value = 'not-allowed'
    rig.slack.sendStop({ envelopeId: 's1', channel: dm, user: 'UOTHER', threadTs: '1.1' })
    await until(() => rig.slack.acks.length === 1)
    rig.stopOutcome.value = 'no-turn'
    rig.slack.sendStop({ envelopeId: 's2', channel: dm, user: me, threadTs: '1.1' })
    await until(() => rig.slack.acks.length === 2)
    expect(rig.logs.filter((l) => l.event === 'ignored').map((l) => l.detail)).toEqual([
      'stop not-allowed',
      'stop no-turn',
    ])
  })

  test('停止の処理が失敗したら stop-failed に記録して ack する', async () => {
    const rig = await start()
    rig.stopOutcome.value = 'fail'
    rig.slack.sendStop({ envelopeId: 's1', channel: dm, user: me, threadTs: '1.1' })
    await until(() => rig.slack.acks.length === 1)
    expect(rig.logs.some((l) => l.event === 'stop-failed')).toBe(true)
  })
})

describe('member_joined_channel', () => {
  test('自分の bot の参加の処理が失敗したら join-failed に記録し、再送させるため ack しない', async () => {
    const rig = await start()
    rig.failNext.value = true
    rig.slack.send({
      type: 'events_api',
      envelope_id: 'j1',
      payload: {
        event: { type: 'member_joined_channel', user: rig.slack.identity.botUserId, channel: 'C1' },
      },
    })
    await until(() => rig.logs.some((l) => l.event === 'join-failed'))
    expect(rig.logs.some((l) => l.event === 'receive-failed')).toBe(false)
    expect(rig.slack.acks).toEqual([])
  })
})

describe('makeSlackChannel', () => {
  test('1 つの app の 3 つの口が、同じ bot token で Slack を呼ぶ', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const port = makeSlackChannel(
      { appToken: Effect.succeed('xapp-test'), botToken: Effect.succeed('xoxb-test') },
      { apiBase: slack.apiBase },
    )
    await Effect.runPromise(
      withLedger(port.deliver)({
        id: 1,
        channel: 'slack',
        room: dm,
        agent: 'personal',
        sessionId: 's',
        turnId: null,
        attachments: [],
        cards: [],
        kind: 'final',
        body: 'こんにちは',
      }),
    )
    await Effect.runPromise(
      port.indicator!.show({ channel: 'slack', agent: 'personal', room: dm, anchor: '1.1' }),
    )
    expect(slack.posts.map((p) => p.token)).toEqual(['xoxb-test'])
    expect(slack.statuses.map((s) => s.token)).toEqual(['xoxb-test'])
    expect(port.fetchAttachment).toBeDefined()
  })
})
