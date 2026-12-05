import type { ScheduleCard } from '@kurumi/agent-runtime/schedule/card'

import { plain, plainOr, splitMessage } from './format.ts'

export const scheduleActions = {
  'new-post': 'schedule:new-post',
  here: 'schedule:here',
} as const

const scheduleValue = (id: number) => `schedule:${id}`

// Slack の 1 つのメッセージは 50 個のブロックまで、section の文は 3000 字まで。カード 1 枚は最大 5 個（区切りを含む）
export const maxCards = 8
const maxBlocks = 50
const maxSectionText = 3000

const summaryLength = 200

const plainText = (text: string) => ({ type: 'plain_text', text, emoji: false })

const mrkdwnSafe = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const statusLabel = {
  active: '予定どおり',
  paused: '一時停止中',
  done: '完了',
  removed: '取り消し',
  expired: '期限切れ',
} as const

const buttonText = {
  'new-post': 'チャンネルに新しく投稿する',
  here: 'このスレッドに返信する',
} as const

const deliveryText = {
  'new-post': '届け先: チャンネルに新しく投稿',
  here: '届け先: このスレッド',
} as const

const isEnded = (card: ScheduleCard) =>
  card.status === 'done' || card.status === 'removed' || card.status === 'expired'

type TextObject = { readonly type: string; readonly text: string; readonly emoji?: boolean }

type Block = {
  readonly type: string
  readonly text?: TextObject
  readonly elements?: readonly {
    readonly type: string
    readonly text?: string | TextObject
    readonly action_id?: string
    readonly value?: string
  }[]
}

const cardBlocks = (card: ScheduleCard): Block[] => {
  const when = mrkdwnSafe(card.when)
  const switching = card.switchable && !isEnded(card)
  const notes = [
    ...(card.changedAfterReply ? ['この返事の後に変更されました'] : []),
    ...(switching ? [deliveryText[card.delivery]] : []),
    ...(card.checkConnection === undefined
      ? []
      : [`先に ${plain(card.checkConnection)} を確かめ、該当があるときだけ動きます`]),
    ...(card.unworded === undefined ? [] : [`詳しい規則: ${plain(card.unworded, 200)}`]),
  ]
  const button = card.delivery === 'here' ? 'new-post' : 'here'
  return [
    // 要約はエージェントが書いた値なので、書式と参照が働かない plain_text で出す
    {
      type: 'section',
      text: plainText(plainOr(card.summary, '（要約がありません）', summaryLength)),
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `:calendar: *${statusLabel[card.status]}*　${card.status === 'removed' ? `~${when}~` : when}`,
      },
    },
    ...(notes.length === 0
      ? []
      : [{ type: 'context', elements: notes.map((note) => plainText(note)) }]),
    ...(switching
      ? [
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                action_id: scheduleActions[button],
                text: plainText(buttonText[button]),
                value: scheduleValue(card.scheduleId),
              },
            ],
          },
        ]
      : []),
  ]
}

// context の plain_text は 2000 字まで
const maxOverflowText = 2_000

/** 1 件ずつ、要約を 40 字までに整えた「要約（状態）」を並べる。入りきらない分は、途中で切らず「ほか N 件」にまとめる */
const overflowLine = (rest: readonly ScheduleCard[]): Block => {
  const entries = rest.map((c) => `${plain(c.summary, 40)}（${statusLabel[c.status]}）`)
  const remainder = (shown: number) =>
    shown < entries.length ? `・ほか ${entries.length - shown} 件` : ''
  let line = `ほか ${entries.length} 件: `
  let shown = 0
  for (const entry of entries) {
    const next = `${line}${shown === 0 ? '' : '・'}${entry}`
    if (next.length + remainder(shown + 1).length > maxOverflowText) break
    line = next
    shown++
  }
  return { type: 'context', elements: [plainText(line + remainder(shown))] }
}

/** `budget` のブロックに収まるカードだけを出し、残りは要約と状態を並べた 1 行にする */
export const cardsBlocks = (cards: readonly ScheduleCard[], budget = maxBlocks): Block[] => {
  const blocks: Block[] = []
  let shown = 0
  for (const card of cards.slice(0, maxCards)) {
    const next = [...(shown === 0 ? [] : [{ type: 'divider' }]), ...cardBlocks(card)]
    const reserve = shown + 1 < cards.length ? 1 : 0
    if (blocks.length + next.length + reserve > budget) break
    blocks.push(...next)
    shown++
  }
  return shown < cards.length ? [...blocks, overflowLine(cards.slice(shown))] : blocks
}

/** 通知の本文として出る文 */
export const cardsText = (cards: readonly ScheduleCard[]) =>
  `予定: ${cards.map((c) => plain(c.summary, 80)).join('、')}`.slice(0, 300)

export const replyWithCards = (text: string, cards: readonly ScheduleCard[]): Block[] => {
  const reply: Block[] =
    text === ''
      ? []
      : [
          ...splitMessage(text, maxSectionText).map((chunk) => ({
            type: 'section',
            text: { type: 'mrkdwn', text: chunk },
          })),
          { type: 'divider' },
        ]
  return [...reply, ...cardsBlocks(cards, maxBlocks - reply.length)]
}
