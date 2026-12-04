import type { AccessAnswer, AccessRequestRow } from '@kurumi/agent-runtime/access-requests'
import { heldInput } from '@kurumi/agent-runtime/access-requests'
import type { InboundInput, ReceiveOutcome } from '@kurumi/agent-runtime/runtime'
import { Effect, Semaphore } from 'effect'

import { type Interaction, inline } from './approval.ts'
import { type Token, callSlack, defaultApiBase } from './deliver.ts'
import { plain } from './format.ts'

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

const preview = 2_900

const plainText = (text: string) => ({ type: 'plain_text', text, emoji: false })

const unescaped = (text: string) =>
  text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')

// 本文は Slack の書式で届く。rich_text の文字の部品は書式を作らないので、人へのメンションだけを部品にして名前で見せる
const bodyBlock = (body: string) => {
  const shown = plain(body, preview + 1)
  const clipped = shown.length > preview ? `${shown.slice(0, preview)}…` : shown
  const elements = clipped
    .split(/<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/)
    .map((part, i) =>
      i % 2 === 1 ? { type: 'user', user_id: part } : { type: 'text', text: unescaped(part) },
    )
    .filter((e) => e.type === 'user' || e.text !== '')
  return { type: 'rich_text', elements: [{ type: 'rich_text_section', elements }] }
}

const whereOf = (row: AccessRequestRow) =>
  `<#${row.room}>${row.mention.threadRoot ? ' のスレッド' : ''}`

const summaryBlocks = (row: AccessRequestRow) => [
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
  bodyBlock(row.mention.body),
]

const requestBlocks = (row: AccessRequestRow) => [
  ...summaryBlocks(row),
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

const decidedText = (row: AccessRequestRow) => {
  const by = `<@${row.answeredBy}>`
  if (row.answer === 'denied') return `${by} が断りました`
  return `${by} が「${row.answer === 'everyone' ? '全員' : '利用者のみ'}」で許しました`
}

const resultText = (row: AccessRequestRow) => {
  const where = whereOf(row)
  if (row.answer === 'denied')
    return `:no_entry: ${decidedText(row)}。${where} では Agent \`${inline(row.agent)}\` を使えません。`
  return row.answer === 'user' && !row.mention.fromUser
    ? `:white_check_mark: ${decidedText(row)}。投稿した人 <@${row.mention.sender}> は利用許可の外なので、${where} では返事をしません。`
    : `:white_check_mark: ${decidedText(row)}。${where} のメッセージに返事します。`
}

type Answered = AccessRequestRow & { readonly answer: AccessAnswer }

// 答えはもう決まっているので、押し直せるのはその答えだけにする
const retryBlocks = (row: Answered) => [
  ...summaryBlocks(row),
  {
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `:warning: ${decidedText(row)}が、その後の処理に失敗しました。もう一度押すと、この答えで続けます。`,
    },
  },
  {
    type: 'actions',
    elements: [
      {
        type: 'button',
        action_id: accessActions[row.answer === 'denied' ? 'deny' : row.answer],
        text: plainText('もう一度'),
        value: String(row.id),
      },
    ],
  },
]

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
  const announcing = Semaphore.makeUnsafe(1)
  const answering = Semaphore.makeUnsafe(1)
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

  const settle = (
    token: Token,
    i: Interaction,
    row: Answered,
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
              text: `${decidedText(row)}が、その後の処理に失敗しました。`,
              blocks: retryBlocks(row),
            }),
          ),
          Effect.catch(() => Effect.void),
        ),
      ),
    )

  const press = (i: Interaction, agent: string, redeliver: Redeliver): Effect.Effect<void> =>
    answering.withPermit(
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
        yield* settle(token, i, { ...row, answer: row.answer }, redeliver)
      }).pipe(Effect.catch((error) => note('access-request-failed', agent, error))),
    )

  return { announce, press }
}
