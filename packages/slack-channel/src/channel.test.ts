import { afterEach, describe, expect, test } from 'bun:test'

import {
  type IndicatorStop,
  type InboundInput,
  type ReceiveOutcome,
  type StopOutcome,
  Undeliverable,
} from '@kurumi/agent-runtime/runtime'
import { Effect, Exit, Scope } from 'effect'

import { makeSlackDeliver } from './deliver.ts'
import { makeSlackDraftPad } from './draft.ts'
import { makeSlackIndicator } from './indicator.ts'
import { type SlackLog, connectSocketMode } from './socket-mode.ts'
import { type FakeSlack, fakeSlack } from './testing.ts'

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

const post = async (kind: 'final' | 'progress' | 'notice', body: string) => {
  const slack = fakeSlack()
  closers.push(() => slack.stop())
  await Effect.runPromise(
    makeSlackDeliver({ botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase })({
      id: 1,
      channel: 'slack',
      room: dm,
      agent: 'personal',
      sessionId: 's',
      turnId: null,
      kind,
      body,
    }),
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
    const deliver = makeSlackDeliver({
      botToken: Effect.succeed('xoxb-test'),
      apiBase: slack.apiBase,
    })
    const outbound = {
      channel: 'slack',
      room: 'C1',
      agent: 'personal',
      sessionId: 's',
      turnId: null,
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

  test('分割した投稿の k 番目が 1 度失敗しても、送り直しは続きから投稿し各部分がちょうど 1 度ずつ届く', async () => {
    const reference = await post('final', longBody)
    for (const k of [1, 2, reference.length]) {
      const slack = fakeSlack()
      closers.push(() => slack.stop())
      slack.failPostAttempts.add(k)
      const deliver = makeSlackDeliver({
        botToken: Effect.succeed('xoxb-test'),
        apiBase: slack.apiBase,
      })
      const outbound = {
        id: 7,
        channel: 'slack',
        room: dm,
        agent: 'personal',
        sessionId: 's',
        turnId: null,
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

  test('投稿した発言の ts を、分けた部分の順に返す', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const ts = await Effect.runPromise(
      makeSlackDeliver({ botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase })({
        id: 1,
        channel: 'slack',
        room: dm,
        agent: 'personal',
        sessionId: 's',
        turnId: null,
        kind: 'final',
        body: longBody,
      }),
    )
    expect(ts.length).toBeGreaterThan(1)
    expect(new Set(ts).size).toBe(ts.length)
    expect(ts).toEqual(slack.posts.map((p) => p.ts))
  })

  test('bot が外された会話への投稿は Undeliverable で失敗し、ほかの失敗はそうならない', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    slack.notInChannel.add('C-LEFT')
    slack.failPostAttempts.add(2)
    const deliver = makeSlackDeliver({
      botToken: Effect.succeed('xoxb-test'),
      apiBase: slack.apiBase,
    })
    const to = (room: string) =>
      Effect.runPromise(
        deliver({
          id: 1,
          channel: 'slack',
          room,
          agent: 'personal',
          sessionId: 's',
          turnId: null,
          kind: 'final',
          body: 'x',
        }).pipe(Effect.flip),
      )
    expect(await to('C-LEFT')).toBeInstanceOf(Undeliverable)
    expect(await to(dm)).not.toBeInstanceOf(Undeliverable)
  })
})

const deliverTo = (slack: FakeSlack) =>
  makeSlackDeliver({ botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase })

const padOn = (slack: FakeSlack) =>
  makeSlackDraftPad({ botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase })

describe('Draft Reply の配達', () => {
  const outbound = {
    id: 1,
    channel: 'slack',
    room: 'C1',
    threadRoot: '1700.1',
    agent: 'personal',
    sessionId: 's',
    turnId: null,
    kind: 'final' as const,
  }
  test('Draft Reply のある final は、新しく投稿せず、その発言を最後の文に書き換える', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const ts = await Effect.runPromise(
      deliverTo(slack)({ ...outbound, body: '**最後の文**', draftMessageId: '1700.9' }),
    )
    expect(ts).toEqual(['1700.9'])
    expect(slack.posts).toEqual([])
    expect(slack.updates).toEqual([
      { token: 'xoxb-test', channel: 'C1', ts: '1700.9', text: '*最後の文*' },
    ])
  })

  test('長い文は、最初の部分だけが Draft Reply を書き換え、残りは同じスレッドへ投稿する', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const ts = await Effect.runPromise(
      deliverTo(slack)({ ...outbound, body: longBody, draftMessageId: '1700.9' }),
    )
    expect(slack.updates.map((u) => u.ts)).toEqual(['1700.9'])
    expect(slack.posts.length).toBeGreaterThan(0)
    expect(slack.posts.every((p) => p.thread_ts === '1700.1')).toBe(true)
    expect(ts).toEqual(['1700.9', ...slack.posts.map((p) => p.ts)])
  })

  test('Draft Reply の発言が消えていたら、新しく投稿して送る', async () => {
    for (const code of ['message_not_found', 'cant_update_message']) {
      const slack = fakeSlack()
      closers.push(() => slack.stop())
      slack.updateError.value = code
      const ts = await Effect.runPromise(
        deliverTo(slack)({ ...outbound, body: '最後の文', draftMessageId: '1700.9' }),
      )
      expect(slack.posts.map((p) => [p.text, p.thread_ts])).toEqual([['最後の文', '1700.1']])
      expect(ts).toEqual(slack.posts.map((p) => p.ts))
    }
  })

  test('それ以外の Slack の失敗は、投稿に切り替えず失敗で返す', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    slack.updateError.value = 'ratelimited'
    const exit = await Effect.runPromiseExit(
      deliverTo(slack)({ ...outbound, body: '最後の文', draftMessageId: '1700.9' }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(slack.posts).toEqual([])
  })
})

describe('makeSlackDraftPad', () => {
  const target = { channel: 'slack', agent: 'personal', room: 'C1', threadRoot: '1700.1' }
  test('出す・書き換える・消すを、部屋と発言の ts を指して送り、文面は final と同じ整形にする', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    const pad = padOn(slack)
    const id = await Effect.runPromise(pad.post(target, '**途中**'))
    await Effect.runPromise(pad.edit(target, id, '**途中** の続き'))
    await Effect.runPromise(pad.remove(target, id))
    expect(slack.posts).toMatchObject([
      {
        channel: 'C1',
        thread_ts: '1700.1',
        text: '*途中*',
        unfurl_links: false,
        unfurl_media: false,
      },
    ])
    expect(slack.posts[0]?.ts).toBe(id)
    expect(slack.updates).toEqual([
      { token: 'xoxb-test', channel: 'C1', ts: id, text: '*途中* の続き' },
    ])
    expect(slack.deletes).toEqual([{ token: 'xoxb-test', channel: 'C1', ts: id }])
  })

  test('スレッドでない会話には thread_ts を付けない', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    await Effect.runPromise(padOn(slack).post({ ...target, threadRoot: undefined }, '途中'))
    expect(slack.posts[0]?.thread_ts).toBeUndefined()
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
