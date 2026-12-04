import type { ChannelInbox } from '@kurumi/agent-runtime/runtime'
import { Effect } from 'effect'

import type { Interaction } from './approval.ts'
import { type Token, callSlack, defaultApiBase } from './deliver.ts'
import { scheduleActions } from './schedule-card.ts'

type Delivery = 'here' | 'new-post'

const deliveryOf: Record<string, Delivery> = {
  [scheduleActions['new-post']]: 'new-post',
  [scheduleActions.here]: 'here',
}

export type SlackSchedulePressOptions = {
  readonly apiBase?: string
  /** 設定は動いている間に変わるので、使うたびに読む */
  readonly userId: Effect.Effect<string, Error>
  /** `botToken` の app を持つ Agent。読み書きする行はこの Agent の分に限る */
  readonly agent: string
  readonly botToken: Token
  readonly store: ChannelInbox['schedulePosts']
  readonly log: (entry: { readonly event: string; readonly detail?: string }) => void
}

export const makeSlackSchedulePress = (options: SlackSchedulePressOptions) => {
  const apiBase = options.apiBase ?? defaultApiBase
  const { agent } = options

  const press = (i: Interaction): Effect.Effect<void> =>
    Effect.gen(function* () {
      const delivery = deliveryOf[i.actionId]
      const id = /^schedule:([1-9][0-9]*)$/.exec(i.value)?.[1]
      if (delivery === undefined || id === undefined) {
        options.log({ event: 'schedule-press-rejected', detail: `${i.actionId} by ${i.user}` })
        return
      }
      // 値は偽れるので、押された投稿が、この部屋のこの Agent の、その予定の切り替えのボタンを持つ投稿かを、送信の記録で確かめる。
      if (!(yield* options.store.carries(agent, i.channel, i.messageTs, Number(id)))) {
        options.log({ event: 'schedule-press-rejected', detail: `${i.actionId} by ${i.user}` })
        return
      }
      const user = yield* options.userId.pipe(Effect.option)
      if (user._tag !== 'Some' || user.value !== i.user) {
        yield* Effect.flatMap(options.botToken, (t) =>
          callSlack(apiBase, 'chat.postEphemeral', t, {
            channel: i.channel,
            user: i.user,
            text: '予定の届け方を変えられるのは、利用者だけです。',
          }),
        )
        return
      }
      yield* options.store.switchDelivery(Number(id), i.user, delivery)
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          options.log({ event: 'schedule-press-failed', detail: `${agent}: ${String(error)}` }),
        ),
      ),
    )

  return { press }
}
