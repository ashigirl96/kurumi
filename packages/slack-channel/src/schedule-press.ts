import { Effect } from 'effect'

import type { Interaction } from './approval.ts'
import { type Token, callSlack, defaultApiBase } from './deliver.ts'
import { scheduleActions } from './schedule-card.ts'

type Delivery = 'here' | 'new-post'

const deliveryOf: Record<string, Delivery> = {
  [scheduleActions['new-post']]: 'new-post',
  [scheduleActions.here]: 'here',
}

type ScheduleStore = {
  /** 押された投稿が、この Agent の、この部屋の登録メッセージなら、その予定の id */
  readonly scheduleOf: (
    agent: string,
    room: string,
    ts: string,
  ) => Effect.Effect<number | undefined, unknown>
  readonly switchDelivery: (
    id: number,
    user: string,
    delivery: Delivery,
  ) => Effect.Effect<unknown, unknown>
}

export type SlackSchedulePressOptions = {
  readonly apiBase?: string
  /** Instance の利用者。設定は動いている間に変わるので、使うたびに読む */
  readonly userId: Effect.Effect<string, Error>
  readonly botToken: (agent: string) => Token | undefined
  readonly store: ScheduleStore
  readonly log: (entry: { readonly event: string; readonly detail?: string }) => void
}

export const makeSlackSchedulePress = (options: SlackSchedulePressOptions) => {
  const apiBase = options.apiBase ?? defaultApiBase

  const press = (i: Interaction, agent: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const delivery = deliveryOf[i.actionId]
      const id = /^schedule:([1-9][0-9]*)$/.exec(i.value)?.[1]
      const token = options.botToken(agent)
      if (delivery === undefined || id === undefined || !token) {
        options.log({ event: 'schedule-press-rejected', detail: `${i.actionId} by ${i.user}` })
        return
      }
      // 値は偽れるので、押された投稿が、この部屋のこの Agent の、その予定の登録メッセージかを、送信の記録で確かめる。
      const found = yield* options.store.scheduleOf(agent, i.channel, i.messageTs)
      if (found !== Number(id)) {
        options.log({ event: 'schedule-press-rejected', detail: `${i.actionId} by ${i.user}` })
        return
      }
      const user = yield* options.userId.pipe(Effect.option)
      if (user._tag !== 'Some' || user.value !== i.user) {
        yield* Effect.flatMap(token, (t) =>
          callSlack(apiBase, 'chat.postEphemeral', t, {
            channel: i.channel,
            user: i.user,
            text: '予定の届け方を変えられるのは、利用者だけです。',
          }),
        )
        return
      }
      yield* options.store.switchDelivery(found, i.user, delivery)
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          options.log({ event: 'schedule-press-failed', detail: `${agent}: ${String(error)}` }),
        ),
      ),
    )

  return { press }
}
