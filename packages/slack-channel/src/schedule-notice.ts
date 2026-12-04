import type { ScheduleNoticeRow } from '@kurumi/agent-runtime/schedule-store'
import { Effect, Semaphore } from 'effect'

import { type Interaction, inline } from './approval.ts'
import { type Token, callSlack, defaultApiBase } from './deliver.ts'
import { plain } from './format.ts'

export const stopAction = 'schedule:stop'

const noticeValue = (id: number) => `schedule:notice:${id}`

// Slack の 1 つの文は 3000 字まで
const preview = 2_900

// cron の * を書式として読ませないため、規則はコードの範囲に入れる。
const codeSpan = (value: string) =>
  `\`${plain(value).replace(/`/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}\``

const plainText = (text: string) => ({ type: 'plain_text', text, emoji: false })

const untrustedText = (body: string) => {
  const shown = plain(body, preview + 1)
  return plainText(shown.length > preview ? `${shown.slice(0, preview)}…` : shown)
}

const whereOf = (row: ScheduleNoticeRow) => `<#${row.room}>${row.threadRoot ? ' のスレッド' : ''}`

const detailBlocks = (row: ScheduleNoticeRow) => [
  {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `*登録した人* <@${row.registrant}>　*会話* ${whereOf(row)}　*予定の番号* ${row.scheduleId}\n*時刻の規則* ${codeSpan(row.rule)}${row.expires === null ? '' : `　*期限* ${inline(row.expires)}`}`,
    },
  },
  { type: 'section', text: untrustedText(row.request) },
]

const noticeBlocks = (row: ScheduleNoticeRow) =>
  row.kind === 'registered'
    ? [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `:calendar: *利用者以外が予定を登録しました*\nAgent \`${inline(row.agent)}\` の予定です。確認は待たずに動いています。`,
          },
        },
        ...detailBlocks(row),
        ...(row.state === 'active'
          ? [
              {
                type: 'actions',
                elements: [
                  {
                    type: 'button',
                    action_id: stopAction,
                    style: 'danger',
                    text: plainText('この予定を止める'),
                    value: noticeValue(row.id),
                  },
                ],
              },
            ]
          : []),
      ]
    : [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `:hourglass: *予定の期限が切れました*\nAgent \`${inline(row.agent)}\` の予定を終了にしました。続けるには \`kurumi schedule extend ${row.scheduleId}\` を流してください。`,
          },
        },
        ...detailBlocks(row),
      ]

const noticeText = (row: ScheduleNoticeRow) =>
  row.kind === 'registered'
    ? `利用者以外が予定を登録しました: ${plain(row.agent)}`
    : `予定の期限が切れました: ${plain(row.agent)}`

type NoticeStore = {
  readonly unannounced: (agent: string) => Effect.Effect<readonly ScheduleNoticeRow[], unknown>
  readonly announced: (id: number, room: string, ts: string) => Effect.Effect<void, unknown>
  readonly stop: (
    agent: string,
    id: number,
    dm: { readonly room: string; readonly ts: string },
  ) => Effect.Effect<ScheduleNoticeRow | undefined, unknown>
}

export type SlackScheduleNoticeOptions = {
  readonly apiBase?: string
  /** 知らせを出す DM の相手で、設定は動いている間に変わるので、使うたびに読む */
  readonly userId: Effect.Effect<string, Error>
  readonly botToken: (agent: string) => Token | undefined
  readonly store: NoticeStore
  readonly log: (entry: { readonly event: string; readonly detail?: string }) => void
}

export const makeSlackScheduleNotices = (options: SlackScheduleNoticeOptions) => {
  const apiBase = options.apiBase ?? defaultApiBase
  const announcing = Semaphore.makeUnsafe(1)
  const call = (token: Token, method: string, body: Record<string, unknown>) =>
    Effect.flatMap(token, (t) => callSlack(apiBase, method, t, body))
  const note = (event: string, agent: string, error: unknown) =>
    Effect.sync(() => options.log({ event, detail: `${agent}: ${String(error)}` }))

  const announce = (agent: string): Effect.Effect<void> =>
    announcing
      .withPermit(
        Effect.gen(function* () {
          const token = options.botToken(agent)
          if (!token) return
          for (const row of yield* options.store.unannounced(agent)) {
            const posted = yield* call(token, 'chat.postMessage', {
              channel: yield* options.userId,
              text: noticeText(row),
              blocks: noticeBlocks(row),
              unfurl_links: false,
              unfurl_media: false,
            })
            if (posted.ts !== undefined && posted.channel !== undefined)
              yield* options.store.announced(row.id, posted.channel, posted.ts)
          }
        }),
      )
      .pipe(Effect.catch((error) => note('schedule-notice-failed', agent, error)))

  const press = (i: Interaction, agent: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const id = /^schedule:notice:([1-9][0-9]*)$/.exec(i.value)?.[1]
      const token = options.botToken(agent)
      if (i.actionId !== stopAction || id === undefined || !token) {
        options.log({ event: 'schedule-notice-rejected', detail: `${i.actionId} by ${i.user}` })
        return
      }
      const user = yield* options.userId.pipe(Effect.option)
      if (user._tag !== 'Some' || user.value !== i.user) {
        yield* call(token, 'chat.postEphemeral', {
          channel: i.channel,
          user: i.user,
          text: '予定を止められるのは、利用者だけです。',
        })
        return
      }
      const row = yield* options.store.stop(agent, Number(id), {
        room: i.channel,
        ts: i.messageTs,
      })
      if (!row) {
        options.log({ event: 'schedule-notice-rejected', detail: `${i.actionId} by ${i.user}` })
        return
      }
      const text = `:no_entry: 予定 ${row.scheduleId} を止めました。次の回から流れません。再開するには \`kurumi schedule resume ${row.scheduleId}\` を流してください。`
      yield* call(token, 'chat.update', {
        channel: i.channel,
        ts: i.messageTs,
        text,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }, ...detailBlocks(row)],
      })
    }).pipe(Effect.catch((error) => note('schedule-notice-failed', agent, error)))

  return { announce, press }
}
