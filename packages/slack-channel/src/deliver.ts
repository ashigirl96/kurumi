import {
  type Deliver,
  type OutboundToDeliver,
  Undeliverable,
  footnoteSeparator,
} from '@kurumi/agent-runtime/channel/outbound'
import type { Rewrite, ScheduleCard } from '@kurumi/agent-runtime/schedule/card'
import { Effect } from 'effect'
import { z } from 'zod'

import { renderOutbound } from './format.ts'
import { cardsText, replyWithCards } from './schedule-card.ts'

export const slackChannelName = 'slack'
export const defaultApiBase = 'https://slack.com/api'

const SlackResponse = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  url: z.string().optional(),
  upload_url: z.string().optional(),
  file_id: z.string().optional(),
  team_id: z.string().optional(),
  bot_id: z.string().optional(),
  user_id: z.string().optional(),
  channel: z.string().optional(),
  ts: z.string().optional(),
})

export type SlackApiOptions = { readonly apiBase?: string }

/** 使うたびに読む。置き換えた値が次の呼び出しから効く */
export type Token = Effect.Effect<string, Error>

export class SlackApiError extends Error {
  readonly code: string
  constructor(method: string, code: string) {
    super(`slack ${method}: ${code}`)
    this.code = code
  }
}

export const callSlack = (
  apiBase: string,
  method: string,
  token: string,
  body: Record<string, unknown>,
  /** `files.getUploadURLExternal` は JSON を受けず、form だけを受ける */
  encoding: 'json' | 'form' = 'json',
): Effect.Effect<z.infer<typeof SlackResponse>, Error> =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(`${apiBase}/${method}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type':
            encoding === 'json'
              ? 'application/json; charset=utf-8'
              : 'application/x-www-form-urlencoded',
        },
        body:
          encoding === 'json'
            ? JSON.stringify(body)
            : new URLSearchParams(
                Object.entries(body).map(([k, v]): [string, string] => [k, String(v)]),
              ).toString(),
        signal,
      })
      const json = SlackResponse.parse(await response.json())
      if (!response.ok || !json.ok)
        throw new SlackApiError(method, json.error ?? String(response.status))
      return json
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

const ReadResponse = z.looseObject({ ok: z.boolean(), error: z.string().optional() })

/** 読むだけのメソッドは JSON の本文を受けないので、引数を query に入れて GET で呼ぶ。 */
export const readSlack = <T>(
  apiBase: string,
  method: string,
  token: string,
  params: Record<string, string>,
  schema: z.ZodType<T>,
): Effect.Effect<T, Error> =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(
        `${apiBase}/${method}?${new URLSearchParams(params).toString()}`,
        {
          headers: { authorization: `Bearer ${token}` },
          signal,
        },
      )
      const json = ReadResponse.parse(await response.json())
      if (!response.ok || !json.ok)
        throw new SlackApiError(method, json.error ?? String(response.status))
      return schema.parse(json)
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

const noticeHeader = {
  type: 'context',
  elements: [{ type: 'mrkdwn', text: ':seedling: *Kurumi からのお知らせ*' }],
}

const noticeBlocks = (text: string, first: boolean) => {
  const at = text.lastIndexOf(footnoteSeparator)
  const body = at < 0 ? text : text.slice(0, at)
  const footnote = at < 0 ? undefined : text.slice(at + footnoteSeparator.length)
  return [
    ...(first ? [noticeHeader] : []),
    { type: 'section', text: { type: 'mrkdwn', text: body } },
    ...(footnote === undefined
      ? []
      : [{ type: 'context', elements: [{ type: 'mrkdwn', text: footnote }] }]),
  ]
}

type FileToUpload = OutboundToDeliver['attachments'][number]

const uploadFile = (
  apiBase: string,
  token: string,
  message: Pick<OutboundToDeliver, 'room' | 'threadRoot'>,
  file: FileToUpload,
) =>
  Effect.gen(function* () {
    const content = Bun.file(file.path)
    const slot = yield* callSlack(
      apiBase,
      'files.getUploadURLExternal',
      token,
      { filename: file.name, length: content.size },
      'form',
    )
    if (slot.upload_url === undefined || slot.file_id === undefined)
      return yield* Effect.fail(new Error('slack files.getUploadURLExternal: no upload_url'))
    const { upload_url, file_id } = slot
    // upload_url に認証の情報が入っているので、ボットのトークンは付けない。
    yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(upload_url, { method: 'POST', body: content, signal })
        if (!response.ok) throw new Error(`slack upload: ${response.status}`)
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
    return yield* callSlack(apiBase, 'files.completeUploadExternal', token, {
      files: [{ id: file_id, title: file.name }],
      channel_id: message.room,
      ...(message.threadRoot !== undefined && { thread_ts: message.threadRoot }),
    })
  })

type Carrier = {
  readonly kind: OutboundToDeliver['kind']
  readonly body: string
  readonly cards: readonly ScheduleCard[]
  readonly attachments?: readonly unknown[]
}

const carrierOf = (message: OutboundToDeliver): Carrier => ({
  ...message,
  cards: message.kind === 'final' || message.kind === 'schedule' ? message.cards : [],
})

const cardOnly = (message: Carrier) =>
  message.kind === 'schedule' || (message.body === '' && message.cards.length > 0)

/** 返事の最後の部分にカードを添える。本文の無い返事は、ファイルだけでもカードだけの 1 部分を持つ */
const partsOf = (message: Carrier) => {
  if (cardOnly(message)) return [cardsText(message.cards)]
  const filesOnly = message.body === '' && (message.attachments?.length ?? 0) > 0
  if (filesOnly) return []
  return renderOutbound(message)
}

const payloadOf = (message: Carrier, text: string, index: number, parts: number) => {
  const last = index === parts - 1
  if (cardOnly(message)) return { text, blocks: replyWithCards('', message.cards) }
  if (message.kind === 'final' && last && message.cards.length > 0)
    return { text, blocks: replyWithCards(text, message.cards) }
  if (message.kind === 'notice')
    return {
      text: text.replace(footnoteSeparator, '\n'),
      blocks: noticeBlocks(text, index === 0),
    }
  return { text }
}

const goneCodes = new Set([
  'not_in_channel',
  'message_not_found',
  'cant_update_message',
  'edit_window_closed',
])

// Slack の ts は 1 つの会話の中でだけ一意なので、会話と並べて書き直し終えた投稿を数える。
const postKey = (post: Rewrite) => `${post.room}:${post.posts.join()}`

// bot が外された会話や、送る権限の無い app には、直すまで何度送っても届かないので、諦めて、覚えていた分を捨てる。
const giveUpUnreachable =
  (forget: () => void) =>
  <A, R>(effect: Effect.Effect<A, unknown, R>): Effect.Effect<A, unknown, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        error instanceof SlackApiError &&
        (error.code === 'not_in_channel' || error.code === 'missing_scope')
          ? new Undeliverable({ reason: error.code })
          : error,
      ),
      Effect.tapError((error) =>
        error instanceof Undeliverable ? Effect.sync(forget) : Effect.void,
      ),
    )

export const makeSlackDeliver = (options: { botToken: Token } & SlackApiOptions): Deliver => {
  const apiBase = options.apiBase ?? defaultApiBase
  // 書き直し終えた投稿の ts は、送信メッセージごとにメモリへ覚える。書き直しは何度やっても同じ結果なので、Host が落ちたらやり直す。
  const rewrittenPosts = new Map<number, Set<string>>()

  // 消された投稿・bot が外された会話・編集の期限を過ぎた投稿は、送り直しても書き直せないので、この会話の配達を止めないよう諦める。
  const rewriteUnlessGone = (token: string, post: Rewrite) => {
    const parts = partsOf(post)
    const index = Math.min(post.posts.length, parts.length) - 1
    const ts = post.posts[index]
    if (ts === undefined || parts[index] === undefined) return Effect.void
    return callSlack(apiBase, 'chat.update', token, {
      channel: post.room,
      ts,
      ...payloadOf(post, parts[index], index, parts.length),
    }).pipe(
      Effect.asVoid,
      Effect.catchIf(
        (error) => error instanceof SlackApiError && goneCodes.has(error.code),
        () => Effect.void,
      ),
    )
  }

  const rewriteAll = (id: number, rewrites: readonly Rewrite[]) => {
    const done = rewrittenPosts.get(id) ?? new Set<string>()
    rewrittenPosts.set(id, done)
    return Effect.flatMap(options.botToken, (token) =>
      Effect.forEach(
        rewrites.filter((post) => !done.has(postKey(post))),
        (post) =>
          rewriteUnlessGone(token, post).pipe(
            Effect.tap(() => Effect.sync(() => void done.add(postKey(post)))),
          ),
        { discard: true },
      ),
    ).pipe(
      Effect.tap(() => Effect.sync(() => void rewrittenPosts.delete(id))),
      giveUpUnreachable(() => rewrittenPosts.delete(id)),
    )
  }

  return (message, progress, record) => {
    if (message.kind === 'schedule-refresh') return rewriteAll(message.id, message.rewrites)
    const carrier = carrierOf(message)
    if (message.kind === 'schedule' && carrier.cards.length === 0) return Effect.void
    const posted = [...progress.posts]
    const threadRoot = () => message.threadRoot ?? (message.startsThread ? posted[0] : undefined)
    const parts = partsOf(carrier)
    // 前の試みで出したカードは、その後の変更の書き直しから漏れているので、今のカードで書き直す。
    const lastPostedBefore = carrier.cards.length > 0 && posted.length === parts.length
    return Effect.forEach(
      parts,
      (text, index) =>
        index < posted.length
          ? Effect.void
          : Effect.flatMap(options.botToken, (token) =>
              callSlack(apiBase, 'chat.postMessage', token, {
                channel: message.room,
                ...(threadRoot() !== undefined && { thread_ts: threadRoot() }),
                ...payloadOf(carrier, text, index, parts.length),
                unfurl_links: false,
                unfurl_media: false,
              }),
            ).pipe(
              Effect.flatMap(({ ts }) =>
                ts === undefined
                  ? Effect.fail(new Error('slack chat.postMessage: no ts'))
                  : record({ kind: 'post', index, platformMessageId: ts }).pipe(
                      Effect.tap(() => Effect.sync(() => void posted.push(ts))),
                    ),
              ),
            ),
      { discard: true },
    ).pipe(
      Effect.andThen(
        lastPostedBefore
          ? Effect.flatMap(options.botToken, (token) =>
              rewriteUnlessGone(token, {
                kind: message.kind === 'schedule' ? 'schedule' : 'final',
                room: message.room,
                body: message.body,
                posts: posted,
                cards: carrier.cards,
              }),
            )
          : Effect.void,
      ),
      Effect.andThen(
        Effect.forEach(
          message.attachments,
          (file, index) =>
            index < progress.files
              ? Effect.void
              : Effect.flatMap(options.botToken, (token) =>
                  uploadFile(
                    apiBase,
                    token,
                    { room: message.room, threadRoot: threadRoot() },
                    file,
                  ),
                ).pipe(Effect.andThen(record({ kind: 'file', index }))),
          { discard: true },
        ),
      ),
      giveUpUnreachable(() => {}),
    )
  }
}
