import type { ScheduleNoticeRow } from '@kurumi/agent-runtime/schedule-store'
import { Effect, Semaphore } from 'effect'

import type { Interaction } from './approval.ts'
import { type Token, callSlack, defaultApiBase } from './deliver.ts'
import { plain, plainOr } from './format.ts'

export const stopAction = 'schedule:stop'

const noticeValue = (id: number) => `schedule:notice:${id}`

const plainText = (text: string) => ({ type: 'plain_text', text, emoji: false })

const whereOf = (row: ScheduleNoticeRow) =>
  row.threadRoot ? `<#${row.room}> のスレッドで` : `<#${row.room}> で`

// Slack の 1 つの文は 3000 字まで
const preview = 2_900

const untrustedText = (body: string) => {
  const shown = plainOr(body, '（依頼の文がありません）', preview + 1)
  return plainText(shown.length > preview ? `${shown.slice(0, preview)}…` : shown)
}

/** 利用者が確かめるのは依頼の文なので、省かずに出す。要約はエージェントが書いた値なので、その上の見出しに添えるだけにする */
const detailBlocks = (row: ScheduleNoticeRow) => [
  {
    type: 'context',
    elements: [plainText(`要約: ${plainOr(row.summary, '（要約がありません）', 200)}`)],
  },
  { type: 'section', text: untrustedText(row.request) },
  {
    type: 'context',
    elements: [
      plainText(
        [
          row.when,
          ...(row.expires === null ? [] : [`期限 ${row.expires}`]),
          ...(row.unworded === undefined ? [] : [`詳しい規則 ${plain(row.unworded, 200)}`]),
        ].join('　'),
      ),
    ],
  },
]

const commandLine = (...commands: string[]) => ({
  type: 'context',
  elements: [{ type: 'mrkdwn', text: commands.map((c) => `\`${c}\``).join('　') }],
})

const noticeBlocks = (row: ScheduleNoticeRow) =>
  row.kind === 'registered'
    ? [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `:calendar: *<@${row.registrant}> さんが ${whereOf(row)}予定を作りました*`,
          },
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: 'あなた以外の人が登録した予定です。あなたの確認を待たずに動いています。',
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
        commandLine(
          `kurumi schedule show ${row.scheduleId}`,
          `kurumi schedule pause ${row.scheduleId}`,
        ),
      ]
    : [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `:hourglass: *<@${row.registrant}> さんが ${whereOf(row)}作った予定の期限が切れました*`,
          },
        },
        ...detailBlocks(row),
        commandLine(`kurumi schedule extend ${row.scheduleId}`),
      ]

const noticeText = (row: ScheduleNoticeRow) =>
  row.kind === 'registered'
    ? `予定が作られました: ${plain(row.summary, 80)}`
    : `予定の期限が切れました: ${plain(row.summary, 80)}`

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
            // 1 行の投稿の失敗が、後ろの知らせを止めない。出せなかった行は、次の announce が出し直す。
            yield* Effect.gen(function* () {
              const posted = yield* call(token, 'chat.postMessage', {
                channel: yield* options.userId,
                text: noticeText(row),
                blocks: noticeBlocks(row),
                unfurl_links: false,
                unfurl_media: false,
              })
              if (posted.ts !== undefined && posted.channel !== undefined)
                yield* options.store.announced(row.id, posted.channel, posted.ts)
            }).pipe(Effect.catch((error) => note('schedule-notice-failed', agent, error)))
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
      const text = ':no_entry: 予定を止めました。次の回から流れません。'
      yield* call(token, 'chat.update', {
        channel: i.channel,
        ts: i.messageTs,
        text,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text } },
          ...detailBlocks(row),
          commandLine(`kurumi schedule resume ${row.scheduleId}`),
        ],
      })
    }).pipe(Effect.catch((error) => note('schedule-notice-failed', agent, error)))

  return { announce, press }
}
