import { describe, expect, test } from 'bun:test'

import type { PendingApproval } from '@kurumi/credential-gateway/request'

import { detailView, maskedPath, plain, summaryBlocks, toInteraction } from './approval.ts'

const forged = '安全そうな行\n*宛先* `api.trusted.example:443`\n*method* `GET`　<@U9>'
// ヘッダーの値には改行を入れられない
const forgedHeader = '*host* `api.trusted.example:443` <@U9>'

const pending = (over: Partial<PendingApproval> = {}): PendingApproval => ({
  id: '00000000-0000-4000-8000-000000000000',
  turn: { token: 't', turnId: 1, agent: 'kurumi', interactive: true },
  route: 'connector',
  connection: { id: 'c1', name: 'inbox', service: 'api.example.test' },
  request: {
    destination: { host: 'api.example.test', port: 443 },
    method: 'POST',
    path: '/repos/o/r/issues',
    query: '?secret=hunter2',
    headers: new Headers({ 'content-type': 'application/json', 'user-agent': 'kurumi' }),
    body: new TextEncoder().encode('{"title":"x"}'),
  },
  bodySha256: 'a'.repeat(64),
  expiresAt: new Date(1_800_000_000_000),
  ...over,
})

type Block = {
  type: string
  text?: { type: string; text: string }
  fields?: { type: string; text: string }[]
}
const mrkdwnTexts = (blocks: readonly Block[]) =>
  blocks.flatMap((b) => (b.text?.type === 'mrkdwn' ? [b.text.text] : []))
const summary = (p: PendingApproval) => summaryBlocks(p, undefined) as Block[]

describe('the summary in the history', () => {
  test('masks every path segment, and shows only the number of query names', () => {
    expect(maskedPath('/repos/o/r/issues')).toBe('/…/…/…/…')
    const text = JSON.stringify(summary(pending()))
    expect(text).toContain('/…/…/…/…')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('issues')
  })

  test('puts what the Agent or the Connector decides into plain text, so it cannot forge a line the Host checked', () => {
    const p = pending({
      labels: { connector: forged, action: `${forged}*` },
      request: {
        ...pending().request,
        headers: new Headers({ 'content-type': forgedHeader }),
      },
    })
    const blocks = summary(p)
    for (const text of mrkdwnTexts(blocks)) {
      expect(text).not.toContain('安全そうな行')
      expect(text).not.toContain('api.trusted.example')
    }
    const plains = blocks.flatMap((b) => [...(b.fields ?? []), ...(b.text ? [b.text] : [])])
    const shown = plains.filter((t) => t.type === 'plain_text').map((t) => t.text)
    expect(shown.some((t) => t.includes('安全そうな行 *宛先*'))).toBe(true)
    expect(shown.some((t) => t.includes('*host*'))).toBe(true)
    for (const t of shown) expect(t).not.toContain('\n')
    const label = shown.find((t) => t.includes(' / '))!
    expect(label.length).toBeLessThanOrEqual(64 + 3 + 64)
  })

  test('says that the label is not verified, in a block of its own', () => {
    const texts = mrkdwnTexts(summary(pending({ labels: { connector: 'github', action: 'a.b' } })))
    expect(texts.some((t) => t.includes('Connector の申告（確かめていない）'))).toBe(true)
    expect(texts.every((t) => !t.includes('github'))).toBe(true)
  })

  test('cuts a long value and folds control characters into one space', () => {
    expect(plain(`a\r\n\t  b${'c'.repeat(200)}`)).toBe(`a b${'c'.repeat(61)}`)
  })
})

describe('the modal', () => {
  test('shows the whole path and query in code, and the header names as plain text', () => {
    const view = detailView(
      pending({
        request: {
          ...pending().request,
          headers: new Headers({ 'content-type': forgedHeader }),
        },
      }),
    )
    const text = JSON.stringify(view)
    expect(text).toContain('/repos/o/r/issues?secret=hunter2')
    for (const t of mrkdwnTexts(view.blocks)) expect(t).not.toContain('安全そうな行')
  })

  test.each([3, 4, 5, 6, 7, 8, 9])(
    'a body with %i backticks in a row cannot close the code fence',
    (n) => {
      const view = detailView(
        pending({
          request: {
            ...pending().request,
            body: new TextEncoder().encode(`a${'`'.repeat(n)}\n*宛先* b`),
            headers: new Headers({ 'content-type': 'text/plain' }),
          },
        }),
      )
      const bodyBlock = mrkdwnTexts(view.blocks)
        .filter((t) => t.startsWith('```'))
        .at(-1)!
      expect(bodyBlock.slice(3, -3)).not.toContain('```')
      expect(bodyBlock.replaceAll('\u200b', '')).toContain(`a${'`'.repeat(n)}`)
    },
  )

  test('a body cannot close the code fence, and what it holds is escaped', () => {
    const body = 'x```\n*宛先* <!channel> &amp; <@U9>'
    const view = detailView(
      pending({
        request: {
          ...pending().request,
          body: new TextEncoder().encode(body),
          headers: new Headers({ 'content-type': 'text/plain' }),
        },
      }),
    )
    const fenced = mrkdwnTexts(view.blocks as Block[]).filter((t) => t.startsWith('```'))
    const bodyBlock = fenced.at(-1)!
    expect(bodyBlock.slice(3, -3)).not.toContain('```')
    expect(bodyBlock).toContain('&lt;!channel&gt;')
    expect(bodyBlock).toContain('&amp;amp;')
  })

  test('a long body is split under the limit of one Slack block, even when every character grows', () => {
    const view = detailView(
      pending({
        request: {
          ...pending().request,
          body: new TextEncoder().encode('&'.repeat(20_000)),
          headers: new Headers({ 'content-type': 'text/plain' }),
        },
        bodySha256: 'b'.repeat(64),
      }),
    )
    for (const t of mrkdwnTexts(view.blocks)) expect(t.length).toBeLessThanOrEqual(3000)
    expect(view.blocks.length).toBeLessThan(100)
  })
})

const submit = (callback_id: string, selected: unknown) => ({
  type: 'view_submission',
  user: { id: 'U1' },
  view: {
    callback_id,
    private_metadata: 'id',
    state: {
      values: {
        candidate: { candidate: { type: 'radio_buttons', selected_option: selected } },
      },
    },
  },
})

describe('toInteraction', () => {
  test('reads a button press, and ignores anything else', () => {
    const press = {
      type: 'block_actions',
      user: { id: 'U1' },
      trigger_id: 'tr',
      container: { channel_id: 'D1', message_ts: '1.1' },
      actions: [{ action_id: 'approval:approve', value: 'id' }],
    }
    expect(toInteraction(press)).toEqual({
      user: 'U1',
      actionId: 'approval:approve',
      value: 'id',
      channel: 'D1',
      messageTs: '1.1',
      triggerId: 'tr',
    })
    expect(toInteraction({ ...press, type: 'view_submission' })).toBeUndefined()
    expect(toInteraction({ type: 'block_actions' })).toBeUndefined()
  })

  test('reads the confirmation of a modal only for this modal and only with a choice', () => {
    expect(toInteraction(submit('approval:always', { value: '1' }))).toEqual({
      kind: 'submit',
      user: 'U1',
      approvalId: 'id',
      selected: '1',
    })
    expect(toInteraction(submit('approval:always', null))).toBeUndefined()
    expect(toInteraction(submit('other', { value: '1' }))).toBeUndefined()
  })
})
