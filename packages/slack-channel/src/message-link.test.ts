import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MessageUnreadable } from '@kurumi/agent-runtime/message-link'
import { Effect } from 'effect'

import { makeSlackFetchAttachment } from './attachment.ts'
import { makeSlackReadMessageLink } from './message-link.ts'
import { fakeSlack } from './testing.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const setup = () => {
  const slack = fakeSlack()
  cleanups.push(() => slack.stop())
  const options = { botToken: Effect.succeed('xoxb-test'), apiBase: slack.apiBase }
  const read = makeSlackReadMessageLink(options)
  const refusal = (link: string) =>
    Effect.runPromise(
      Effect.flip(read(link)).pipe(
        Effect.map((e) => (e instanceof MessageUnreadable ? e.reason : String(e))),
      ),
    )
  return { slack, read: (link: string) => Effect.runPromise(read(link)), refusal, options }
}

const workspace = 'https://kurumi-test.slack.com'
const photo = { id: 'F1', name: 'shot.png', mimetype: 'image/png', size: 3 }

describe('Slack のメッセージのリンクを読む', () => {
  test('根の発言のリンクは、会話の発言一覧から ts の 1 件を、本文・投稿した人・時刻・添付の参照で返す', async () => {
    const { slack, read } = setup()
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
      attachments: [{ name: 'shot.png', type: 'image/png', ref: 'F1', size: 3 }],
    })
    expect(slack.lookups).toContain('conversations.history C1 1700000000.000100')
  })

  test('スレッドの返信のリンクは、スレッドの発言から ts が一致する 1 件を返す', async () => {
    const { slack, read } = setup()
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
      `${workspace}/archives/C1`,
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
})
