import { afterEach, describe, expect, test } from 'bun:test'

import type { AccessAnswer, AccessRequestRow } from '@kurumi/agent-runtime/access-requests'
import { Effect } from 'effect'

import { type Redeliver, makeSlackAccessRequests } from './access-request.ts'
import { fakeSlack } from './testing.ts'

const closers: (() => void)[] = []
afterEach(() => closers.splice(0).forEach((close) => close()))

const waiting = (body: string): AccessRequestRow => ({
  id: 7,
  channel: 'slack',
  agent: 'kurumi',
  room: 'C1',
  mention: {
    platformMessageId: '1.1',
    sender: 'U1',
    senderName: 'u1',
    fromUser: true,
    conversationKind: 'channel',
    conversationName: 'general',
    body,
    receivedAtMs: 1_800_000_000_000,
  },
  joined: null,
  answer: null,
  answeredBy: null,
  answeredAt: null,
  dmTs: null,
  createdAt: new Date(1_800_000_000_000),
})

const setup = (initial = waiting('<@UBOT1> 手伝って')) => {
  const slack = fakeSlack()
  closers.push(() => slack.stop())
  let row = initial
  const requests = makeSlackAccessRequests({
    apiBase: slack.apiBase,
    agent: 'kurumi',
    userId: Effect.succeed('U1'),
    botToken: Effect.succeed('xoxb-test'),
    log: () => {},
    store: {
      unannounced: () => Effect.succeed(row.dmTs === null ? [row] : []),
      announced: (_, dmTs) => Effect.sync(() => void (row = { ...row, dmTs })),
      answer: (_, __, answer: AccessAnswer, by) =>
        Effect.sync(() => {
          if (row.answer === null) row = { ...row, answer, answeredBy: by }
          return row
        }),
    },
  })
  const press = (actionId: string, redeliver: Redeliver) =>
    Effect.runPromise(
      requests.press(
        { user: 'U1', actionId, value: '7', channel: 'D1', messageTs: 'dm.1', triggerId: 't' },
        redeliver,
      ),
    )
  return { slack, requests, press }
}

const actionIds = (blocks: unknown) => JSON.stringify(blocks).match(/access:\w+/g) ?? []

describe('利用許可の依頼の DM', () => {
  test('答えを書いた後に続きが失敗すると、決まった答えと、その答えで押し直すボタンだけを出す', async () => {
    const { slack, press } = setup()
    await press('access:user', () => Effect.fail(new Error('redeliver failed')))

    const failed = slack.updates.at(-1)!
    expect(failed.text).toContain('「利用者のみ」で許しました')
    expect(actionIds(failed.blocks)).toEqual(['access:user'])
    expect(JSON.stringify(failed.blocks)).toContain('"text":"もう一度"')

    let redelivered = 0
    await press('access:user', () => Effect.sync(() => ((redelivered += 1), 'stored' as const)))
    expect(redelivered).toBe(1)
    expect(slack.updates.at(-1)!.text).toContain(
      '「利用者のみ」で許しました。<#C1> のメッセージに返事します。',
    )
    expect(actionIds(slack.updates.at(-1)!.blocks)).toEqual([])
  })

  test('本文は、人へのメンションを名前の部品にし、ほかは書式を作らない文字のまま見せる', async () => {
    const { slack, requests } = setup(
      waiting('<@UBOT1> *会話* <#C9> &lt;b&gt; <https://x.example|安全> &amp;'),
    )
    await Effect.runPromise(requests.announce)

    expect(JSON.stringify(slack.posts[0]!.blocks)).toContain(
      JSON.stringify({
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'user', user_id: 'UBOT1' },
              { type: 'text', text: ' *会話* <#C9> <b> <https://x.example|安全> &' },
            ],
          },
        ],
      }),
    )
  })

  test.each([
    ['access:user', '「利用者のみ」'],
    ['access:everyone', '「全員」'],
  ])(
    '加わったときの依頼をメンションの無いまま %s で許すと、流し直さず、次のメンションから返事すると伝える',
    async (actionId, answer) => {
      const { slack, press } = setup({ ...waiting(''), mention: null, joined: { inviter: 'U2' } })
      let redelivered = 0
      await press(actionId, () => Effect.sync(() => ((redelivered += 1), 'stored' as const)))

      expect(redelivered).toBe(0)
      expect(slack.updates.at(-1)!.text).toBe(
        `:white_check_mark: <@U1> が${answer}で許しました。<#C1> でメンションされたら返事します。`,
      )
    },
  )
})
