import { afterEach, describe, expect, test } from 'bun:test'

import {
  type InboundInput,
  type ReceiveOutcome,
  Undeliverable,
} from '@kurumi/agent-runtime/runtime'
import { Effect, Exit, Scope } from 'effect'

import { makeSlackDeliver } from './deliver.ts'
import { type SlackLog, connectSocketMode } from './socket-mode.ts'
import { type FakeSlack, fakeSlack } from './testing.ts'

const me = 'UME'
const dm = 'D1'

type Rig = {
  slack: FakeSlack
  received: InboundInput[]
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
  const logs: SlackLog[] = []
  const failNext = { value: false }
  const scope = await Effect.runPromise(Scope.make())
  await Effect.runPromise(
    connectSocketMode({
      appToken: 'xapp-test',
      userId: me,
      agent: 'personal',
      apiBase: slack.apiBase,
      reconnectDelay: '10 millis',
      pingInterval: '30 millis',
      pongTimeout: '30 millis',
      log: (entry) => void logs.push(entry),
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

describe('Socket Mode の受信', () => {
  test('設定した利用者のメッセージが、接続の Agent の受信として receive に届き、成功の後に ack される', async () => {
    const { slack, received } = await start()
    slack.send(message('e1', { ts: '1700.5', text: 'こんにちは' }))
    await until(() => slack.acks.length === 1)
    expect(slack.acks[0]).toEqual({ envelope_id: 'e1' })
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      channel: 'slack',
      conversation: dm,
      agent: 'personal',
      platformMessageId: '1700.5',
      sender: me,
      body: 'こんにちは',
    })
  })

  test('ほかの利用者と bot 自身のメッセージは receive に届かず、ack だけ返る', async () => {
    const { slack, received, logs } = await start()
    slack.send(message('e1', { user: 'UOTHER' }))
    slack.send(message('e2', { user: undefined, bot_id: 'B1', subtype: 'bot_message' }))
    slack.send(message('e3', { bot_id: 'B1' }))
    await until(() => slack.acks.length === 3)
    expect(received).toHaveLength(0)
    expect(logs.filter((l) => l.event === 'ignored')).toHaveLength(3)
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

  test('Agent の名前のコマンドの stop と new が /stop と /new の受信になり、利用者だけに見える返事を ack に付ける', async () => {
    const { slack, received } = await start('stop')
    const slash = (id: string, name: string, text: string, user = me) => ({
      type: 'slash_commands',
      envelope_id: id,
      accepts_response_payload: true,
      payload: { command: name, text, user_id: user, channel_id: dm, trigger_id: `t-${id}` },
    })
    slack.send(slash('c1', '/personal', 'stop'))
    slack.send(slash('c2', '/personal', ' new '))
    slack.send(slash('c3', '/personal', 'stop', 'UOTHER'))
    slack.send(slash('c4', '/work', 'stop'))
    slack.send(slash('c5', '/stop', ''))
    slack.send(slash('c6', '/personal', 'restart'))
    await until(() => slack.acks.length === 6)
    expect(
      received.map((r) => [r.body, r.platformMessageId, r.sender, r.conversation, r.agent]),
    ).toEqual([
      ['/stop', 't-c1', me, dm, 'personal'],
      ['/new', 't-c2', me, dm, 'personal'],
    ])
    expect(slack.acks[0]?.payload?.response_type).toBe('ephemeral')
    expect(slack.acks.slice(2).map((a) => a.payload)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })

  test('非公開チャンネルのメッセージも受信になる', async () => {
    const { slack, received } = await start()
    slack.send(message('e1', { channel: 'G1', channel_type: 'group', ts: '4.4' }))
    await until(() => received.length === 1)
    expect(received[0]).toMatchObject({ conversation: 'G1', platformMessageId: '4.4' })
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
    makeSlackDeliver({ botToken: 'xoxb-test', apiBase: slack.apiBase })({
      id: 1,
      channel: 'slack',
      conversation: dm,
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

  test('分割した投稿の k 番目が 1 度失敗しても、送り直しは続きから投稿し各部分がちょうど 1 度ずつ届く', async () => {
    const reference = await post('final', longBody)
    for (const k of [1, 2, reference.length]) {
      const slack = fakeSlack()
      closers.push(() => slack.stop())
      slack.failPostAttempts.add(k)
      const deliver = makeSlackDeliver({ botToken: 'xoxb-test', apiBase: slack.apiBase })
      const outbound = {
        id: 7,
        channel: 'slack',
        conversation: dm,
        agent: 'personal',
        sessionId: 's',
        turnId: null,
        kind: 'final' as const,
        body: longBody,
      }
      expect(Exit.isFailure(await Effect.runPromiseExit(deliver(outbound)))).toBe(true)
      await Effect.runPromise(deliver(outbound))
      expect(slack.posts.map((p) => p.text)).toEqual(reference.map((p) => p.text))
    }
  })

  test('bot が外された会話への投稿は Undeliverable で失敗し、ほかの失敗はそうならない', async () => {
    const slack = fakeSlack()
    closers.push(() => slack.stop())
    slack.notInChannel.add('C-LEFT')
    slack.failPostAttempts.add(2)
    const deliver = makeSlackDeliver({ botToken: 'xoxb-test', apiBase: slack.apiBase })
    const to = (conversation: string) =>
      Effect.runPromise(
        deliver({
          id: 1,
          channel: 'slack',
          conversation,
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
