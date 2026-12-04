import { describe, expect, test } from 'bun:test'

import type { PendingApproval } from '@kurumi/credential-gateway/request'

import { detailView, maskedPath, summaryBlocks, toInteraction } from './approval.ts'
import { plain } from './format.ts'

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
const plainTexts = (blocks: readonly Block[]) =>
  blocks.flatMap((b) => (b.text?.type === 'plain_text' ? [b.text.text] : []))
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

const b64 = (s: string) => Buffer.from(s).toString('base64')
const mime = [
  'From: me@example.com',
  'To: friend@example.com',
  `Subject: =?UTF-8?B?${b64('明日の')}?=`,
  ` =?UTF-8?Q?=E4=BA=88=E5=AE=9A?=`,
  'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/plain; charset=UTF-8',
  'Content-Transfer-Encoding: base64',
  '',
  b64('10時に駅で会いましょう。'),
  '--b1',
  'Content-Type: text/html; charset=UTF-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  '<p>=E9=A7=85=E3=81=A7</p>=',
  '<p>end</p>',
  '--b1--',
  '',
].join('\r\n')
const gmailSend = (over: Partial<PendingApproval['request']> = {}) =>
  pending({
    request: {
      ...pending().request,
      path: '/gmail/v1/users/me/messages/send',
      query: '',
      body: new TextEncoder().encode(
        JSON.stringify({
          raw: Buffer.from(mime).toString('base64url'),
          threadId: '18c9f0a1b2c3d4e5',
        }),
      ),
      ...over,
    },
  })

const raw = (message: string) =>
  new TextEncoder().encode(JSON.stringify({ raw: Buffer.from(message).toString('base64url') }))
const modalText = (body: Uint8Array) =>
  mrkdwnTexts(detailView(gmailSend({ body })).blocks).join('\n')

const encodedMail = (to: string) => Buffer.from(`To: ${to}\r\n\r\nbody`).toString('base64url')

describe('a mail in a base64url field', () => {
  test('the modal shows its recipient, subject and body as text', () => {
    const text = mrkdwnTexts(detailView(gmailSend()).blocks).join('\n')
    expect(text).toContain('*本文の欄を復号したもの（Agent が決めた値）*')
    expect(plainTexts(detailView(gmailSend()).blocks)).toEqual(
      expect.arrayContaining(['欄 ["raw"]']),
    )
    expect(text).toContain('To: friend@example.com')
    expect(text).toContain('Subject: 明日の予定')
    expect(text).toContain('10時に駅で会いましょう。')
    expect(text).toContain('&lt;p&gt;駅で&lt;/p&gt;&lt;p&gt;end&lt;/p&gt;')
    expect(plainTexts(detailView(gmailSend()).blocks)).not.toContain('欄 ["threadId"]')
    expect(text.indexOf('明日の予定')).toBeLessThan(text.indexOf('*本文*'))
  })

  test('is decoded only for the modal: the summary in the history has none of it, and the bytes sent stay the same', () => {
    const p = gmailSend()
    detailView(p)
    expect(p.request.body).toEqual(gmailSend().request.body)
    const text = JSON.stringify(summary(p))
    for (const s of ['friend@example.com', '明日', '駅']) expect(text).not.toContain(s)
  })

  test('leaves a field alone when it does not decode to text', () => {
    const view = detailView(
      gmailSend({
        body: new TextEncoder().encode(
          JSON.stringify({
            raw: Buffer.from([
              0xff, 0xfe, 0x00, 0x01, 0x80, 0x90, 0xa0, 0xb0, 0xc0, 0xd0, 0xe0, 0xf0,
            ]).toString('base64url'),
          }),
        ),
      }),
    )
    expect(mrkdwnTexts(view.blocks).join('\n')).not.toContain('復号したもの')
  })

  test('shows the last part of a multipart without its closing delimiter', () => {
    const text = modalText(
      raw(
        'To: a@example.com\r\nContent-Type: multipart/mixed; boundary=b1\r\n\r\nPREAMBLE\r\n--b1\r\n\r\nhello\r\n--b1x\r\n--b1\r\nContent-Type: text/plain\r\n\r\nSECRET PART\r\n',
      ),
    )
    expect(text).toContain('--b1x')
    expect(text).toContain('SECRET PART')
    expect(text).toContain('PREAMBLE')
  })

  test('a decoded subject cannot forge a header line', () => {
    const text = modalText(
      raw(
        `To: a@example.com\r\nSubject: =?UTF-8?B?${Buffer.from('hi\r\nTo: boss@example.com').toString('base64')}?=\r\n\r\nbody`,
      ),
    )
    expect(text).toContain('Subject: hi  To: boss@example.com')
    expect(text).not.toContain('\nTo: boss@example.com')
  })

  test('many encoded fields keep the modal under the Slack block limit, and say what was left out', () => {
    const body = new TextEncoder().encode(
      JSON.stringify(
        Object.fromEntries(
          Array.from({ length: 60 }, (_, i) => [
            `f${i}`,
            Buffer.from(`field number ${i}`).toString('base64url'),
          ]),
        ),
      ),
    )
    const view = detailView(gmailSend({ body }))
    expect(view.blocks.length).toBeLessThan(100)
    expect(JSON.stringify(view)).toContain('復号できる欄はほかに 56 個あります')
  })

  test('leaves the message encoded when a header that decides the decoding comes twice', () => {
    const text = modalText(
      raw(
        `To: a@example.com\r\nContent-Transfer-Encoding: base64\r\nContent-Transfer-Encoding: 7bit\r\n\r\n${Buffer.from('shown').toString('base64')}`,
      ),
    )
    expect(text).toContain(Buffer.from('shown').toString('base64'))
    expect(text).not.toContain('\nshown')
  })

  test('decodes nothing when the JSON has the same key twice', () => {
    const body = new TextEncoder().encode(
      `{"raw":"${encodedMail('a@example.com')}","raw":"${encodedMail('b@example.com')}"}`,
    )
    expect(modalText(body)).not.toContain('復号したもの')
  })

  test('a bare CR and a line separator cannot start a forged line', () => {
    const text = modalText(
      raw('To: a@example.com\rBcc: x@example.com\u2028To: b@example.com\r\n\r\nbody'),
    )
    expect(text).toContain('To: a@example.com␍Bcc: x@example.com\uFFFDTo: b@example.com')
  })

  test('a deeply nested body still opens the modal', () => {
    const deep = `${'{"a":'.repeat(100_000)}1${'}'.repeat(100_000)}`
    const view = detailView(gmailSend({ body: new TextEncoder().encode(deep) }))
    expect(mrkdwnTexts(view.blocks).join('\n')).not.toContain('復号したもの')
  })

  test('reads a base64 body only when it is canonical', () => {
    const text = modalText(
      raw(`To: a@example.com\r\nContent-Transfer-Encoding: base64\r\n\r\naGk=aGk=`),
    )
    expect(text).toContain('aGk=aGk=')
  })

  test('counts a field left out for space among the ones not shown', () => {
    const long = Buffer.from('x'.repeat(30_000)).toString('base64url')
    const short = Buffer.from('short field text').toString('base64url')
    const body = new TextEncoder().encode(JSON.stringify({ a: long, b: short }))
    expect(JSON.stringify(detailView(gmailSend({ body })))).toContain(
      '復号できる欄はほかに 1 個あります',
    )
  })

  test('shows the field path as it is, so two fields cannot look the same', () => {
    const body = new TextEncoder().encode(
      JSON.stringify({ r_aw: Buffer.from('To: a@example.com\r\n\r\nbody').toString('base64url') }),
    )
    expect(plainTexts(detailView(gmailSend({ body })).blocks)).toContain('欄 ["r_aw"]')
  })

  test.each([
    'multipart/mixed; boundary*0=b1',
    'multipart/mixed; x="; boundary=b1"',
    'multipart/mixed; boundary = b1',
    'multipart/mixed; x="a\\"; boundary=b1; y=""',
    'multipart/mixed; boundary=(c)b1',
  ])('leaves the message encoded when Content-Type is %p', (type) => {
    const part = Buffer.from('hidden part').toString('base64')
    const text = modalText(
      raw(
        `To: a@example.com\r\nContent-Type: ${type}\r\n\r\n--b1\r\nContent-Transfer-Encoding: base64\r\n\r\n${part}\r\n--b1--\r\n`,
      ),
    )
    expect(text).toContain(part)
    expect(text).not.toContain('hidden part')
  })
})
