import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MessageUnreadable, type ReadScope } from '@kurumi/agent-runtime/channel/message-link'
import { Effect } from 'effect'

import { makeSlackFetchAttachment } from './attachment.ts'
import { makeSlackReadMessageLink } from './message-link.ts'
import { fakeSlack } from './testing.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const request = (
  link: string,
  mode: 'message' | 'thread' | 'channel' = 'message',
  extra: { limit?: number; scope?: ReadScope } = {},
) => ({
  link,
  read: mode,
  limit: extra.limit ?? 50,
  scope: extra.scope ?? { kind: 'any' as const },
})

const setup = () => {
  const slack = fakeSlack()
  cleanups.push(() => slack.stop())
  const options = { botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase }
  const read = makeSlackReadMessageLink(options)
  const refusal = (...args: Parameters<typeof request>) =>
    Effect.runPromise(
      Effect.flip(read(request(...args))).pipe(
        Effect.map((e) => (e instanceof MessageUnreadable ? e.reason : String(e))),
      ),
    )
  return {
    slack,
    read: async (...args: Parameters<typeof request>) =>
      await Effect.runPromise(read(request(...args))),
    readOne: async (...args: Parameters<typeof request>) =>
      (await Effect.runPromise(read(request(...args))))[0]!,
    refusal,
    options,
  }
}

const workspace = 'https://kurumi-test.slack.com'
const own = { kind: 'own-or-public' as const, room: 'C1' }
const photo = { id: 'F1', name: 'shot.png', mimetype: 'image/png', size: 3 }

describe('Slack のメッセージのリンクを読む', () => {
  test('根の発言のリンクは、会話の発言一覧から ts の 1 件を、本文・投稿した人・時刻・添付の参照で返す', async () => {
    const { slack, readOne: read } = setup()
    slack.users.set('U2', 'Alice')
    slack.history.set('C1', [
      { ts: '1700000000.000100', user: 'U2', text: '図です &lt;見て&gt;', files: [photo] },
    ])
    const message = await read(`${workspace}/archives/C1/p1700000000000100`)
    expect(message).toEqual({
      sender: 'U2',
      senderName: 'Alice',
      postedAt: new Date(1700000000 * 1000),
      body: '図です <見て>',
      link: `${workspace}/archives/C1/p1700000000000100`,
      attachments: [{ name: 'shot.png', type: 'image/png', ref: 'F1', size: 3 }],
    })
    expect(slack.lookups).toContain('conversations.history C1 1700000000.000100')
  })

  test('スレッドの返信のリンクは、スレッドの発言から ts が一致する 1 件を返す', async () => {
    const { slack, readOne: read } = setup()
    slack.users.set('U3', 'Bob')
    slack.threads.set('C1:1700000000.000100', [
      { ts: '1700000000.000100', user: 'U2', text: '根' },
      { ts: '1700000005.000200', user: 'U3', text: '返信です' },
    ])
    const message = await read(
      `${workspace}/archives/C1/p1700000005000200?thread_ts=1700000000.000100&cid=C1`,
    )
    expect(message).toMatchObject({ sender: 'U3', senderName: 'Bob', body: '返信です' })
    expect(message.attachments).toBeUndefined()
    expect(slack.lookups).toContain('conversations.replies C1 1700000000.000100')
  })

  test('リンクの形でないもの・ほかの workspace は、Slack を読まずに理由を返す', async () => {
    const { slack, refusal } = setup()
    for (const notLink of [
      'こんにちは',
      `${workspace}/archives/C1/p123`,
      'https://example.com/archives/C1/p1700000000000100',
    ])
      expect(await refusal(notLink)).toContain('リンクの形ではありません')
    expect(await refusal('https://other.slack.com/archives/C1/p1700000000000100')).toContain(
      'ほかの workspace',
    )
    expect(slack.lookups.filter((l) => l.startsWith('conversations.'))).toEqual([])
  })

  test('DM と 3 人以上の DM は、会話の種類を Slack に確かめて、発言を読まずに断る', async () => {
    const { slack, refusal } = setup()
    slack.directs.set('D1', 'im')
    slack.directs.set('C7', 'mpim')
    slack.history.set('C7', [{ ts: '1700000000.000100', user: 'U2', text: '内緒' }])
    for (const room of ['D1', 'C7'])
      expect(await refusal(`${workspace}/archives/${room}/p1700000000000100`)).toBe(
        'DM のメッセージは、リンクから読めません',
      )
    expect(slack.lookups.filter((l) => l.startsWith('conversations.'))).toEqual([
      'conversations.info D1',
      'conversations.info C7',
    ])
  })

  test('会話の種類を確かめられなければ、発言を読まずに Slack の失敗を理由にして断る', async () => {
    const { slack, refusal } = setup()
    slack.history.set('C1', [{ ts: '1700000000.000100', user: 'U2', text: '本文' }])
    slack.failNext.set('conversations.info', ['missing_scope'])
    expect(await refusal(`${workspace}/archives/C1/p1700000000000100`)).toContain('missing_scope')
    expect(slack.lookups.filter((l) => l.startsWith('conversations.history'))).toEqual([])
  })

  test('bot が参加していない会話と、無いメッセージは、それぞれ理由を返す', async () => {
    const { slack, refusal } = setup()
    slack.notInChannel.add('C2')
    expect(await refusal(`${workspace}/archives/C2/p1700000000000100`)).toContain(
      'bot が参加していません',
    )
    // 非公開チャンネルに参加していない bot には、Slack は channel_not_found を返す。
    expect(await refusal(`${workspace}/archives/G9/p1700000000000100`)).toContain(
      'bot が参加していません',
    )
    slack.history.set('C1', [{ ts: '1700000000.000100', user: 'U2', text: '別の発言' }])
    expect(await refusal(`${workspace}/archives/C1/p1700000009000100`)).toContain(
      'メッセージが見つかりません',
    )
    expect(
      await refusal(`${workspace}/archives/C1/p1700000009000100?thread_ts=1700000000.000100`),
    ).toContain('メッセージが見つかりません')
  })

  test('添付の取り込みが not_visible を受けたら、bot が参加していないという理由になる', async () => {
    const { slack, options } = setup()
    const dir = mkdtempSync(join(tmpdir(), 'kurumi-link-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    slack.failNext.set('files.info', ['not_visible'])
    const failure = await Effect.runPromise(
      Effect.flip(
        makeSlackFetchAttachment(options)(
          { name: 'a.png', type: 'image/png', ref: 'F1' },
          join(dir, 'a.png'),
          1000,
        ),
      ),
    )
    expect(failure).toMatchObject({
      _tag: 'AttachmentUnavailable',
      reason: expect.stringContaining('bot が参加していません'),
    })
  })

  test('ほかの app の投稿を含めて、スレッド全体を古い順に、発言ごとのリンク付きで返す', async () => {
    const { slack, read } = setup()
    slack.users.set('U3', 'Bob')
    slack.threads.set('C1:1700000000.000100', [
      { ts: '1700000000.000100', user: 'U2', text: '根', files: [photo] },
      { ts: '1700000005.000200', user: 'U3', text: '返信' },
      { ts: '1700000009.000300', bot_id: 'B1', text: '別の app' },
    ])
    const messages = await read(
      `${workspace}/archives/C1/p1700000005000200?thread_ts=1700000000.000100`,
      'thread',
    )
    expect(messages.map((m) => [m.body, m.link])).toEqual([
      ['根', `${workspace}/archives/C1/p1700000000000100`],
      ['返信', `${workspace}/archives/C1/p1700000005000200?thread_ts=1700000000.000100`],
      ['別の app', `${workspace}/archives/C1/p1700000009000300?thread_ts=1700000000.000100`],
    ])
    expect(messages[0]!.attachments).toEqual([
      { name: 'shot.png', type: 'image/png', ref: 'F1', size: 3 },
    ])
    expect(messages[2]!.sender).toBe('B1')
  })

  test('チャンネルは、リンクの位置から過去へ limit 件を古い順に返し、返したリンクでさらに遡れる', async () => {
    const { slack, read } = setup()
    slack.history.set(
      'C1',
      [1, 2, 3, 4, 5].map((n) => ({ ts: `170000000${n}.000100`, user: 'U2', text: `発言${n}` })),
    )
    const page = await read(`${workspace}/archives/C1/p1700000004000100`, 'channel', { limit: 2 })
    expect(page.map((m) => m.body)).toEqual(['発言3', '発言4'])
    const older = await read(page[0]!.link, 'channel', { limit: 2 })
    expect(older.map((m) => m.body)).toEqual(['発言2', '発言3'])
    for (const latest of [`${workspace}/archives/C1`, '<#C1>', '<#C1|general>']) {
      const now = await read(latest, 'channel', { limit: 3 })
      expect(now.map((m) => m.body)).toEqual(['発言3', '発言4', '発言5'])
    }
  })

  test('利用者のみの会話の範囲では、ほかのチャンネルも読める', async () => {
    const { slack, read } = setup()
    slack.history.set('C2', [{ ts: '1700000000.000100', user: 'U2', text: '別の部屋' }])
    const messages = await read(`${workspace}/archives/C2/p1700000000000100`, 'message', {
      scope: { kind: 'any' },
    })
    expect(messages.map((m) => m.body)).toEqual(['別の部屋'])
  })

  test('全員の会話の範囲では、ほかの公開チャンネルを、メッセージ・スレッド・チャンネルのどれでも読める', async () => {
    const { slack, read } = setup()
    slack.conversations.set('C2', 'random')
    slack.history.set('C2', [{ ts: '1700000000.000100', user: 'U2', text: '公開' }])
    slack.threads.set('C2:1700000000.000100', [
      { ts: '1700000000.000100', user: 'U2', text: '公開' },
    ])
    for (const mode of ['message', 'thread', 'channel'] as const)
      expect(
        (await read(`${workspace}/archives/C2/p1700000000000100`, mode, { scope: own })).map(
          (m) => m.body,
        ),
      ).toEqual(['公開'])
  })

  test('全員の会話の範囲では、非公開チャンネルを名前を伏せて断り、履歴を呼ばない。自分の非公開チャンネルと、利用者のみの会話の範囲では読める', async () => {
    const { slack, read, refusal } = setup()
    for (const room of ['C1', 'C2']) {
      slack.conversations.set(room, room === 'C1' ? 'mine' : 'secret')
      slack.privates.add(room)
      slack.history.set(room, [{ ts: '1700000000.000100', user: 'U2', text: `秘密${room}` }])
      slack.threads.set(`${room}:1700000000.000100`, [
        { ts: '1700000000.000100', user: 'U2', text: `秘密${room}` },
      ])
    }
    for (const mode of ['message', 'thread', 'channel'] as const)
      expect(
        await refusal(`${workspace}/archives/C2/p1700000000000100`, mode, { scope: own }),
      ).toContain('C2')
    expect(await refusal('<#C2>', 'channel', { scope: own })).not.toContain('secret')
    expect(await refusal('<#C2>', 'channel', { scope: own })).toContain('DM')
    expect(slack.lookups.filter((l) => /history|replies/.test(l))).toEqual([])
    const mine = await read(`${workspace}/archives/C1/p1700000000000100`, 'thread', { scope: own })
    expect(mine.map((m) => m.body)).toEqual(['秘密C1'])
    const anyScope = await read(`${workspace}/archives/C2/p1700000000000100`, 'message')
    expect(anyScope.map((m) => m.body)).toEqual(['秘密C2'])
  })

  test('全員の会話の範囲では、is_private が答えに無い別のチャンネルは断る', async () => {
    const { slack, refusal } = setup()
    slack.history.set('C2', [{ ts: '1700000000.000100', user: 'U2', text: '不明' }])
    slack.unknownPrivacy.add('C2')
    expect(await refusal('<#C2>', 'channel', { scope: own })).toContain('DM')
    expect(slack.lookups.filter((l) => /history|replies/.test(l))).toEqual([])
  })

  test('DM のリンクは、利用者のみの会話の範囲でも全員の会話の範囲でも断る', async () => {
    const { slack, refusal } = setup()
    slack.directs.set('D1', 'im')
    expect(await refusal('<#D1>', 'channel', { scope: own })).toBe(
      'DM のメッセージは、リンクから読めません',
    )
    expect(await refusal(`${workspace}/archives/D1/p1700000000000100`, 'thread')).toBe(
      'DM のメッセージは、リンクから読めません',
    )
    expect(await refusal('<#D1>', 'channel')).toBe('DM のメッセージは、リンクから読めません')
  })

  test('thread と message はメッセージのリンクが要る', async () => {
    const { slack, refusal } = setup()
    expect(await refusal('<#C1>', 'thread')).toContain('メッセージのリンクが要ります')
    expect(slack.lookups).toEqual([])
  })
})
