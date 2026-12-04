import type { RegistrationMessage } from '@kurumi/agent-runtime/runtime'

import { plain } from './format.ts'

export const scheduleActions = {
  'new-post': 'schedule:new-post',
  here: 'schedule:here',
} as const

const scheduleValue = (id: number) => `schedule:${id}`

// Slack の 1 つの文は 3000 字まで
const preview = 2_900

const plainText = (text: string) => ({ type: 'plain_text', text, emoji: false })

const shortened = (value: string) => {
  const shown = plain(value, preview + 1)
  return shown.length > preview ? `${shown.slice(0, preview)}…` : shown
}

const stateNote = { active: '', paused: '（一時停止中）', ended: '（終了）' } as const

const deliveryText = {
  here: '届け方: この会話に続けて答える',
  'new-post': '届け方: 回ごとに答えを本流へ新規投稿する',
} as const

/** 依頼の文は誰かが書いた値なので、書式と参照が働かない plain_text で出す */
export const registrationBlocks = (card: RegistrationMessage) => {
  const button = card.delivery === 'here' ? 'new-post' : 'here'
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `:calendar: *予定を登録しました*${stateNote[card.state]}　予定の番号 ${card.scheduleId}`,
      },
    },
    { type: 'section', text: plainText(shortened(card.request)) },
    {
      type: 'section',
      text: plainText(
        [
          `時刻の規則: ${card.rule}`,
          card.times.length === 0
            ? '次の回: なし'
            : `次の ${card.times.length} 回:\n${card.times.map((t) => `・${t}`).join('\n')}`,
          deliveryText[card.delivery],
          ...(card.checkConnection === undefined
            ? []
            : [`起こす前の確認: Connection ${card.checkConnection}`]),
        ].join('\n'),
      ),
    },
    ...(card.state === 'ended' || !card.switchable
      ? []
      : [
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                action_id: scheduleActions[button],
                text: plainText(
                  button === 'new-post' ? '本流に新規投稿する' : 'このスレッドに戻す',
                ),
                value: scheduleValue(card.scheduleId),
              },
            ],
          },
        ]),
  ]
}

export const registrationText = (card: RegistrationMessage) =>
  `予定を登録しました: ${shortened(card.request)}`
