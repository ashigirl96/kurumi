import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  type OutboundToDeliver,
  Undeliverable,
  footnoteSeparator,
} from '@kurumi/agent-runtime/channel/outbound'
import type { ScheduleCard } from '@kurumi/agent-runtime/schedule/card'
import { Effect } from 'effect'

import { makeSlackDeliver } from './deliver.ts'
import { cardsBlocks, maxCards } from './schedule-card.ts'
import { fakeSlack, withLedger } from './testing.ts'

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

const card = (over: Partial<ScheduleCard> = {}): ScheduleCard => ({
  scheduleId: 7,
  summary: '帰る前にコンビニに寄るのを忘れずにお知らせします',
  status: 'active',
  when: '毎日 9:00',
  unworded: undefined,
  checkConnection: undefined,
  delivery: 'here',
  switchable: true,
  changedAfterReply: false,
  ...over,
})

const buttons = (c: ScheduleCard) =>
  cardsBlocks([c])
    .filter((b) => b.type === 'actions')
    .flatMap((b) => b.elements ?? [])

const shown = (cards: readonly ScheduleCard[]) => JSON.stringify(cardsBlocks(cards))

describe('予定のカード', () => {
  test('要約は plain_text で出し、状態と規則を出し、次の予定は出さない', () => {
    const blocks = cardsBlocks([card({ summary: '*太字* と <!channel> と @here' })])
    expect(blocks[0]).toEqual({
      type: 'section',
      text: { type: 'plain_text', text: '*太字* と <!channel> と @here', emoji: false },
    })
    const text = shown([card()])
    expect(text).toContain('予定どおり')
    expect(text).toContain('毎日 9:00')
    expect(text).not.toContain('次の予定')
    expect(text).not.toMatch(/今日|明日|あと \d/)
  })

  test('予定の番号・cron の式・時刻帯の名前は、言葉にできた規則のカードに出ない', () => {
    const blocks = cardsBlocks([card()])
    const text = JSON.stringify(blocks.filter((b) => b.type !== 'actions'))
    expect(text).not.toContain('7')
    expect(text).not.toMatch(/cron|Asia\//)
  })

  test('要約が整えて空になる値でも、空の plain_text は出さない', () => {
    const text = shown([card({ summary: ' \u0007\n ' })])
    expect(text).toContain('（要約がありません）')
    expect(text).not.toContain('"text":""')
  })

  test('言葉にできない cron だけ、式を詳しい規則として小さく出す', () => {
    const text = shown([card({ when: '決まった規則で繰り返し', unworded: '*/15 9-17 * * 1-5' })])
    expect(text).toContain('詳しい規則: */15 9-17 * * 1-5')
    expect(shown([card()])).not.toContain('詳しい規則')
  })

  test('起こす前の確認は、先に確かめて該当があるときだけ動くと書く', () => {
    expect(shown([card({ checkConnection: 'gh' })])).toContain(
      '先に gh を確かめ、該当があるときだけ動きます',
    )
    expect(shown([card()])).not.toContain('確かめ')
  })

  test('取り消しは時刻に取り消し線を引き、終わったカードはボタンを出さない', () => {
    const removed = shown([card({ status: 'removed', unworded: undefined, switchable: true })])
    expect(removed).toContain('取り消し')
    expect(removed).toContain('~毎日 9:00~')
    expect(removed).not.toContain('"button"')
    for (const [status, label] of [
      ['done', '完了'],
      ['expired', '期限切れ'],
    ] as const) {
      const ended = shown([card({ status })])
      expect(ended).toContain(label)
      expect(ended).not.toContain('"button"')
    }
    expect(shown([card({ status: 'paused' })])).toContain('一時停止中')
  })

  test('届け方のボタンは、切り替えられる予定にだけ付き、今と逆の届け先を言葉で書く', () => {
    expect(buttons(card({ switchable: false }))).toEqual([])
    const [toNewPost] = buttons(card({ delivery: 'here' }))
    expect(toNewPost).toMatchObject({
      action_id: 'schedule:new-post',
      text: { text: 'チャンネルに新しく投稿する' },
      value: 'schedule:7',
    })
    const [toHere] = buttons(card({ delivery: 'new-post' }))
    expect(toHere).toMatchObject({
      action_id: 'schedule:here',
      text: { text: 'このスレッドに返信する' },
    })
  })

  test('1 つの投稿のカードは 8 枚までで、残りは要約と今の状態を並べた 1 行にする', () => {
    const cards = Array.from({ length: 11 }, (_, i) =>
      card({ scheduleId: i + 1, summary: `要約 ${i + 1}` }),
    )
    const blocks = cardsBlocks(cards)
    const summaries = blocks.filter((b) => b.type === 'section' && b.text?.type === 'plain_text')
    expect(summaries).toHaveLength(maxCards)
    expect(JSON.stringify(blocks.at(-1))).toContain(
      'ほか 3 件: 要約 9（予定どおり）・要約 10（予定どおり）・要約 11（予定どおり）',
    )
    expect(blocks.length).toBeLessThanOrEqual(50)
    const paused = cardsBlocks([...cards.slice(0, 10), card({ ...cards[10], status: 'paused' })])
    expect(JSON.stringify(paused.at(-1))).toContain('要約 11（一時停止中）')
  })

  test('9 枚目からの 1 行は、1 件ずつ要約を 40 字までにし、入りきらない分は途中で切らず「ほか N 件」にまとめる', () => {
    const cards = Array.from({ length: 80 }, (_, i) =>
      card({ scheduleId: i + 1, summary: `${i + 1} 番 ${'あ'.repeat(60)}` }),
    )
    const line = cardsBlocks(cards, 50).at(-1)?.elements?.[0]?.text
    const text = typeof line === 'string' ? line : ''
    expect(text.length).toBeLessThanOrEqual(2_000)
    expect(text).toStartWith('ほか 72 件: 9 番 ')
    const entries = text.replace(/^ほか 72 件: /, '').split('・')
    const last = entries.pop()
    expect(last).toMatch(/^ほか \d+ 件$/)
    expect(entries.every((e) => /^\d+ 番 あ+（予定どおり）$/.test(e))).toBe(true)
    expect(entries.length + Number(/\d+/.exec(last ?? '')?.[0])).toBe(72)
  })

  test('切り替えられる会話のカードは、今の届け先を書き、切り替えられないカードは書かない', () => {
    expect(shown([card({ delivery: 'here' })])).toContain('届け先: このスレッド')
    expect(shown([card({ delivery: 'new-post' })])).toContain('届け先: チャンネルに新しく投稿')
    expect(shown([card({ switchable: false })])).not.toContain('届け先')
    expect(shown([card({ status: 'done' })])).not.toContain('届け先')
  })

  test('返事の後に変えられた予定のカードは、そのことを小さく添える', () => {
    expect(shown([card({ changedAfterReply: true })])).toContain('この返事の後に変更されました')
    expect(shown([card()])).not.toContain('この返事の後に変更されました')
  })
})

const dm = 'D1'

const message = (over: Record<string, unknown>) =>
  ({
    attachments: [],
    id: 1,
    channel: 'slack',
    room: dm,
    agent: 'personal',
    sessionId: 's',
    turnId: null,
    kind: 'final',
    body: '',
    cards: [],
    ...over,
  }) as OutboundToDeliver

const start = () => {
  const slack = fakeSlack()
  closers.push(() => slack.stop())
  const deliver = withLedger(
    makeSlackDeliver({
      botToken: Effect.succeed('xoxb-test'),
      apiBase: slack.apiBase,
    }),
  )
  return { slack, deliver }
}

describe('カードを添えた配達', () => {
  test('返事とカードは 1 つの投稿で、返事は mrkdwn のブロックに、通知の文には返事が入る', async () => {
    const { slack, deliver } = start()
    await Effect.runPromise(deliver(message({ body: '登録しました', cards: [card()] })))
    expect(slack.posts).toHaveLength(1)
    const [post] = slack.posts
    expect(post?.text).toBe('登録しました')
    expect(post?.blocks?.[0]).toEqual({
      type: 'section',
      text: { type: 'mrkdwn', text: '登録しました' },
    })
    expect(JSON.stringify(post?.blocks)).toContain('毎日 9:00')
  })

  test('返事が複数の投稿に分かれるときは、最後の投稿にだけカードを付ける', async () => {
    const { slack, deliver } = start()
    const body = Array.from({ length: 400 }, (_, i) => `row ${i}`).join('\n')
    const ts = await Effect.runPromise(deliver(message({ body, cards: [card()] })))
    expect(slack.posts.length).toBeGreaterThan(1)
    expect(ts).toEqual(slack.posts.map((p) => p.ts))
    expect(slack.posts.slice(0, -1).every((p) => p.blocks === undefined)).toBe(true)
    expect(JSON.stringify(slack.posts.at(-1)?.blocks)).toContain('毎日 9:00')
  })

  test('カードを添える部分の返事は、3000 字までの section に分け、ブロックは 50 個に収める', async () => {
    const { slack, deliver } = start()
    const body = '```' + 'x'.repeat(120) + '\n' + 'a'.repeat(2900) + '\n```'
    const cards = Array.from({ length: 9 }, (_, i) => card({ scheduleId: i + 1 }))
    await Effect.runPromise(deliver(message({ body, cards })))
    const blocks = (slack.posts.at(-1)?.blocks ?? []) as {
      type: string
      text?: { type: string; text: string }
    }[]
    const sections = blocks.filter((b) => b.type === 'section' && b.text?.type === 'mrkdwn')
    expect(sections.every((b) => (b.text?.text.length ?? 0) <= 3000)).toBe(true)
    expect(sections.every((b) => (b.text?.text.match(/```/g)?.length ?? 0) % 2 === 0)).toBe(true)
    expect(blocks.length).toBeLessThanOrEqual(50)
    expect(JSON.stringify(blocks)).toContain('a'.repeat(100))
  })

  test('返事の無いターンのカードは、カードだけの投稿になる', async () => {
    const { slack, deliver } = start()
    await Effect.runPromise(deliver(message({ kind: 'schedule', cards: [card()] })))
    expect(slack.posts).toHaveLength(1)
    expect(slack.posts[0]?.text).toContain('帰る前にコンビニに')
    expect(slack.posts[0]?.blocks?.[0]).toMatchObject({ type: 'section' })
  })

  test('書き直しは、カードを持つ投稿の最後の部分を、今のカードで置き換え、新しい投稿を出さない', async () => {
    const { slack, deliver } = start()
    const body = Array.from({ length: 400 }, (_, i) => `row ${i}`).join('\n')
    const posts = await Effect.runPromise(deliver(message({ body, cards: [card()] })))
    const ts = await Effect.runPromise(
      deliver(
        message({
          id: 2,
          kind: 'schedule-refresh',
          rewrites: [
            {
              kind: 'final',
              room: dm,
              body,
              posts,
              cards: [card({ status: 'removed' })],
            },
          ],
        }),
      ),
    )
    expect(ts).toEqual([])
    expect(slack.posts).toHaveLength(posts.length)
    expect(slack.updates).toHaveLength(1)
    expect(slack.updates[0]).toMatchObject({ channel: dm, ts: posts.at(-1) })
    expect(JSON.stringify(slack.updates[0]?.blocks)).toContain('取り消し')
  })
})

const withFile = (over: Partial<OutboundToDeliver>) => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-card-'))
  closers.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'a.txt')
  writeFileSync(path, '中身')
  return message({ attachments: [{ name: 'a.txt', type: 'text/plain', path }], ...over })
}

const rewriteAfter = async (
  deliver: ReturnType<typeof start>['deliver'],
  sent: OutboundToDeliver,
  posts: readonly string[],
) => {
  await Effect.runPromise(
    deliver(
      message({
        id: 2,
        kind: 'schedule-refresh',
        rewrites: [
          {
            kind: 'final',
            room: dm,
            body: sent.body,
            posts,
            cards: [card({ status: 'paused' })],
          },
        ],
      }),
    ),
  )
}

describe('ファイルとカードを持つ返事', () => {
  test('本文とファイルの返事は、本文の投稿にカードを付け、ファイルは別に上げる。書き直しは本文の投稿を直す', async () => {
    const { slack, deliver } = start()
    const sent = withFile({ body: '作りました', cards: [card()] })
    const posts = await Effect.runPromise(deliver(sent))
    expect(slack.uploads.map((u) => u.name)).toEqual(['a.txt'])
    expect(slack.posts).toHaveLength(1)
    expect(JSON.stringify(slack.posts[0]?.blocks)).toContain('毎日 9:00')
    await rewriteAfter(deliver, sent, posts)
    expect(slack.updates).toHaveLength(1)
    expect(slack.updates[0]).toMatchObject({ channel: dm, ts: slack.posts[0]?.ts })
    expect(JSON.stringify(slack.updates[0]?.blocks)).toContain('一時停止')
  })

  test('ファイルだけの返事でもカードは 1 つの投稿に出て、書き直せる', async () => {
    const { slack, deliver } = start()
    const sent = withFile({ body: '', cards: [card()] })
    const posts = await Effect.runPromise(deliver(sent))
    expect(slack.uploads.map((u) => u.name)).toEqual(['a.txt'])
    expect(slack.posts).toHaveLength(1)
    expect(JSON.stringify(slack.posts[0]?.blocks)).toContain('毎日 9:00')
    expect(posts).toEqual(slack.posts.map((p) => p.ts))
    await rewriteAfter(deliver, sent, posts)
    expect(slack.updates[0]).toMatchObject({ channel: dm, ts: slack.posts[0]?.ts })
  })
})

describe('配達の送り直し', () => {
  test('カードを付けた部分が出た後にファイルで落ちた返事は、送り直すとき、その部分を今のカードで書き直す', async () => {
    const { slack, deliver } = start()
    slack.failUploadAttempts.add(1)
    const sent = withFile({ body: '作りました', cards: [card()] })
    expect((await Effect.runPromiseExit(deliver(sent)))._tag).toBe('Failure')
    expect(slack.posts).toHaveLength(1)
    const retried = await Effect.runPromise(
      deliver(message({ ...sent, cards: [card({ status: 'paused' })] })),
    )
    expect(retried).toEqual([slack.posts[0]!.ts])
    expect(slack.posts).toHaveLength(1)
    expect(slack.uploads).toHaveLength(1)
    expect(slack.updates.map((u) => u.ts)).toEqual([slack.posts[0]!.ts])
    expect(JSON.stringify(slack.updates[0]?.blocks)).toContain('一時停止中')
  })

  test('書き直しの途中で時間切れになっても、送り直しは書き直し終えた投稿を飛ばして続きから書く', async () => {
    const { slack, deliver } = start()
    const posts = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        Effect.runPromise(deliver(message({ id: 10 + i, body: `返事 ${i}`, cards: [card()] }))),
      ),
    )
    const refresh = message({
      id: 2,
      kind: 'schedule-refresh',
      rewrites: posts.map((ts) => ({
        kind: 'final',
        room: dm,
        body: '返事',
        posts: ts,
        cards: [card({ status: 'paused' })],
      })),
    })
    slack.failUpdateAttempts.add(3)
    expect((await Effect.runPromiseExit(deliver(refresh)))._tag).toBe('Failure')
    await Effect.runPromise(deliver(refresh))
    expect(slack.updates.map((u) => u.ts)).toEqual(posts.map((ts) => ts[0]!))
  })
})

describe('書き直しの諦め', () => {
  test('権限が無くて諦めた書き直しは、後で同じ id が来たら、書き直し終えた投稿も含めて最初から書く', async () => {
    const { slack } = start()
    let failFrom: number | undefined = 1
    let updates = 0
    const proxy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        const method = new URL(request.url).pathname.split('/').at(-1)
        if (method !== 'chat.update') return fetch(`${slack.apiBase}/${method}`, request)
        return failFrom !== undefined && updates++ >= failFrom
          ? Response.json({ ok: false, error: 'missing_scope' })
          : fetch(`${slack.apiBase}/${method}`, request)
      },
    })
    closers.push(() => void proxy.stop(true))
    const deliver = withLedger(
      makeSlackDeliver({
        botToken: Effect.succeed('xoxb-test'),
        apiBase: `http://127.0.0.1:${proxy.port}/api`,
      }),
    )
    const refresh = message({
      id: 2,
      kind: 'schedule-refresh',
      rewrites: ['C1', 'D1'].map((room) => ({
        kind: 'final' as const,
        room,
        body: '返事',
        posts: ['1796342430.000010'],
        cards: [card({ status: 'paused' })],
      })),
    })
    expect(await Effect.runPromise(Effect.flip(deliver(refresh)))).toBeInstanceOf(Undeliverable)
    failFrom = undefined
    await Effect.runPromise(deliver(refresh))
    expect(slack.updates.map((u) => u.channel)).toEqual(['C1', 'C1', 'D1'])
  })
})

describe('配達の送り直し（会話と添付）', () => {
  test('書き直しの途中で落ちた送り直しは、別の会話の同じ ts の投稿を、書き直し終えたものと見なさない', async () => {
    const { slack, deliver } = start()
    const refresh = message({
      id: 2,
      kind: 'schedule-refresh',
      rewrites: ['C1', 'D1'].map((room) => ({
        kind: 'final' as const,
        room,
        body: '返事',
        posts: ['1796342430.000010'],
        cards: [card({ status: 'paused' })],
      })),
    })
    slack.failUpdateAttempts.add(2)
    expect((await Effect.runPromiseExit(deliver(refresh)))._tag).toBe('Failure')
    await Effect.runPromise(deliver(refresh))
    expect(slack.updates.map((u) => u.channel)).toEqual(['C1', 'D1'])
  })

  test('添付で諦めた返事は、出し終えていた部分の ts を Undeliverable に載せる', async () => {
    const { slack } = start()
    const proxy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        const method = new URL(request.url).pathname.split('/').at(-1)
        return method === 'files.getUploadURLExternal'
          ? Response.json({ ok: false, error: 'missing_scope' })
          : fetch(`${slack.apiBase}/${method}`, request)
      },
    })
    closers.push(() => void proxy.stop(true))
    const deliver = withLedger(
      makeSlackDeliver({
        botToken: Effect.succeed('xoxb-test'),
        apiBase: `http://127.0.0.1:${proxy.port}/api`,
      }),
    )
    const error = await Effect.runPromise(
      Effect.flip(deliver(withFile({ body: '作りました', cards: [card()] }))),
    )
    expect(error).toBeInstanceOf(Undeliverable)
    expect(error).toMatchObject({ reason: 'missing_scope' })
    expect(deliver.posted(1)).toEqual([slack.posts[0]!.ts])
  })
})

describe('知らせの最後の行', () => {
  test('footnoteSeparator より後ろは、本文の section と分けた小さな context に出し、通知の文には改行で続ける', async () => {
    const { slack, deliver } = start()
    await Effect.runPromise(
      deliver(
        message({ kind: 'notice', body: `本文です${footnoteSeparator}kurumi schedule show 3` }),
      ),
    )
    const [post] = slack.posts
    expect(post?.text).toBe('本文です\nkurumi schedule show 3')
    expect(post?.blocks?.map((b) => b.type)).toEqual(['context', 'section', 'context'])
    expect(JSON.stringify(post?.blocks?.[1])).not.toContain('kurumi schedule')
    expect(JSON.stringify(post?.blocks?.[2])).toContain('kurumi schedule show 3')
  })
})
