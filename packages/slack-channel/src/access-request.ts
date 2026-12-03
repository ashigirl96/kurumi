import type { AccessAnswer, AccessRequestRow } from '@kurumi/agent-runtime/access-requests'
import { heldInput } from '@kurumi/agent-runtime/access-requests'
import type { InboundInput, ReceiveOutcome } from '@kurumi/agent-runtime/runtime'
import { Effect, Semaphore } from 'effect'

import { type Interaction, inline, plain } from './approval.ts'
import { type Token, callSlack, defaultApiBase } from './deliver.ts'

const accessActions = {
  deny: 'access:deny',
  everyone: 'access:everyone',
  user: 'access:user',
} as const

const answerOf: Record<string, AccessAnswer> = {
  [accessActions.deny]: 'denied',
  [accessActions.everyone]: 'everyone',
  [accessActions.user]: 'user',
}

// Slack の 1 つの文は 3000 字まで
const preview = 2_900

const excerpt = (body: string) => {
  const shown = plain(body, preview + 1)
  return shown.length > preview ? `${shown.slice(0, preview)}…` : shown
}

const plainText = (text: string) => ({ type: 'plain_text', text, emoji: false })

const whereOf = (row: AccessRequestRow) =>
  `<#${row.room}>${row.mention.threadRoot ? ' のスレッド' : ''}`

/** 履歴に残るので、Agent と同じ会話の人が決められる値（本文）は書式を持たない plain_text で出す */
const requestBlocks = (row: AccessRequestRow) => [
  {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `:key: *利用許可の依頼*\nAgent \`${inline(row.agent)}\` が、まだ利用許可の無い会話でメンションされました。`,
    },
  },
  {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `*会話* ${whereOf(row)}　*投稿した人* <@${row.mention.sender}>${row.mention.fromUser ? '（あなた）' : ''}`,
    },
  },
  { type: 'section', text: plainText(excerpt(row.mention.body)) },
  {
    type: 'actions',
    elements: [
      {
        type: 'button',
        action_id: accessActions.deny,
        style: 'danger',
        text: plainText('Deny'),
        value: String(row.id),
      },
      {
        type: 'button',
        action_id: accessActions.everyone,
        text: plainText('Allow everyone'),
        value: String(row.id),
      },
      {
        type: 'button',
        action_id: accessActions.user,
        style: 'primary',
        text: plainText('Allow only me'),
        value: String(row.id),
      },
    ],
  },
  {
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: '「全員」は、この Agent の記憶、作業場所、資格情報をその会話のメンバーに見せてよい場合だけ選んでください。',
      },
    ],
  },
]

const resultText = (row: AccessRequestRow) => {
  const by = `<@${row.answeredBy}>`
  const where = whereOf(row)
  if (row.answer === 'denied')
    return `:no_entry: ${by} が断りました。${where} では Agent \`${inline(row.agent)}\` を使えません。`
  const level = row.answer === 'everyone' ? '全員' : '利用者のみ'
  return row.answer === 'user' && !row.mention.fromUser
    ? `:white_check_mark: ${by} が「${level}」で許しました。投稿した人 <@${row.mention.sender}> は利用許可の外なので、${where} では返事をしません。`
    : `:white_check_mark: ${by} が「${level}」で許しました。${where} のメッセージに返事します。`
}

type AccessRequestStore = {
  readonly unannounced: (agent: string) => Effect.Effect<readonly AccessRequestRow[], unknown>
  readonly announced: (id: number, dmTs: string) => Effect.Effect<void, unknown>
  readonly answer: (
    agent: string,
    id: number,
    answer: AccessAnswer,
    by: string,
  ) => Effect.Effect<AccessRequestRow | undefined, unknown>
}

export type SlackAccessRequestOptions = {
  readonly apiBase?: string
  /** Instance の利用者。依頼はこの人と app の DM に出す。設定は動いている間に変わるので、使うたびに読む */
  readonly userId: Effect.Effect<string, Error>
  readonly botToken: (agent: string) => Token | undefined
  readonly store: AccessRequestStore
  readonly log: (entry: { readonly event: string; readonly detail?: string }) => void
}

export type Redeliver = (input: InboundInput) => Effect.Effect<ReceiveOutcome, unknown>

export const makeSlackAccessRequests = (options: SlackAccessRequestOptions) => {
  const apiBase = options.apiBase ?? defaultApiBase
  // 出す処理と押下の処理を 1 本ずつ流すので、同じ依頼を 2 度出さず、同じ答えを 2 度流し直さない。
  const one = Semaphore.makeUnsafe(1)
  const call = (token: Token, method: string, body: Record<string, unknown>) =>
    Effect.flatMap(token, (t) => callSlack(apiBase, method, t, body))
  const note = (event: string, agent: string, error: unknown) =>
    Effect.sync(() => options.log({ event, detail: `${agent}: ${String(error)}` }))

  /** DM に出せていない待ちの依頼を、1 通ずつ出す。失敗した依頼は、次に呼ばれたときに出し直す */
  const announce = (agent: string): Effect.Effect<void> =>
    one
      .withPermit(
        Effect.gen(function* () {
          const token = options.botToken(agent)
          if (!token) return
          const rows = yield* options.store.unannounced(agent)
          for (const row of rows) {
            const posted = yield* call(token, 'chat.postMessage', {
              channel: yield* options.userId,
              text: `利用許可の依頼: ${plain(row.agent)}`,
              blocks: requestBlocks(row),
              unfurl_links: false,
              unfurl_media: false,
            })
            if (posted.ts !== undefined) yield* options.store.announced(row.id, posted.ts)
          }
        }),
      )
      .pipe(Effect.catch((error) => note('access-request-failed', agent, error)))

  /** 押された DM のメッセージを、決まった答えで書き直す。失敗したら、ボタンを残したまま失敗を足す */
  const settle = (
    token: Token,
    i: Interaction,
    row: AccessRequestRow,
    redeliver: Redeliver,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (row.answer !== 'denied') yield* redeliver(heldInput(row))
      const text = resultText(row)
      yield* call(token, 'chat.update', {
        channel: i.channel,
        ts: i.messageTs,
        text,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
      })
    }).pipe(
      Effect.catch((error) =>
        note('access-request-failed', row.agent, error).pipe(
          Effect.andThen(
            call(token, 'chat.update', {
              channel: i.channel,
              ts: i.messageTs,
              text: '失敗しました。もう一度押してください。',
              blocks: [
                ...requestBlocks(row),
                {
                  type: 'context',
                  elements: [
                    { type: 'mrkdwn', text: ':warning: 失敗しました。もう一度押してください。' },
                  ],
                },
              ],
            }),
          ),
          Effect.catch(() => Effect.void),
        ),
      ),
    )

  /** 答えられるのは Instance の利用者だけ。待っていれば答えを書き、終わっていれば、最初の答えでやり直す */
  const press = (i: Interaction, agent: string, redeliver: Redeliver): Effect.Effect<void> =>
    one.withPermit(
      Effect.gen(function* () {
        const user = yield* options.userId.pipe(Effect.option)
        const answer = answerOf[i.actionId]
        const id = /^\d+$/.test(i.value) ? Number(i.value) : undefined
        const token = options.botToken(agent)
        if (
          user._tag !== 'Some' ||
          user.value !== i.user ||
          !answer ||
          id === undefined ||
          !token
        ) {
          options.log({ event: 'access-request-rejected', detail: `${i.actionId} by ${i.user}` })
          return
        }
        const row = yield* options.store.answer(agent, id, answer, i.user)
        if (!row?.answer) return
        yield* settle(token, i, row, redeliver)
      }).pipe(Effect.catch((error) => note('access-request-failed', agent, error))),
    )

  return { announce, press }
}
