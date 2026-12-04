import { type Deliver, type OutboundToDeliver, Undeliverable } from '@kurumi/agent-runtime/runtime'
import { Effect } from 'effect'
import { z } from 'zod'

import { renderOutbound } from './format.ts'
import { registrationBlocks, registrationText } from './registration-message.ts'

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

const noticeBlocks = (text: string, first: boolean) => [
  ...(first ? [noticeHeader] : []),
  { type: 'section', text: { type: 'mrkdwn', text } },
]

const undeliverableCodes = new Set([
  'not_in_channel',
  'message_not_found',
  'cant_update_message',
  'edit_window_closed',
])

type FileToUpload = OutboundToDeliver['attachments'][number]

/** 3 段（URL を取る、中身を送る、確定する）のアップロード。確定で、会話（スレッドなら根）にメッセージとして出る */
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

export const makeSlackDeliver = (options: { botToken: Token } & SlackApiOptions): Deliver => {
  // 上げ終えたファイルの数を、投稿し終えた部分と同じく送信メッセージごとに覚える。
  const uploadedFiles = new Map<number, number>()
  // 送り直しで続きから出すために、投稿し終えた部分の ts を送信メッセージごとに覚える。
  const postedParts = new Map<number, string[]>()
  return (message) => {
    const card = message.schedule
    if (card !== undefined) {
      const text = registrationText(card)
      const blocks = registrationBlocks(card)
      return Effect.flatMap(options.botToken, (token) =>
        card.updateTs === undefined
          ? callSlack(options.apiBase ?? defaultApiBase, 'chat.postMessage', token, {
              channel: message.room,
              ...(message.threadRoot !== undefined && { thread_ts: message.threadRoot }),
              text,
              blocks,
              unfurl_links: false,
              unfurl_media: false,
            }).pipe(
              Effect.flatMap(({ ts }) =>
                ts === undefined
                  ? Effect.fail(new Error('slack chat.postMessage: no ts'))
                  : Effect.succeed([ts]),
              ),
            )
          : callSlack(options.apiBase ?? defaultApiBase, 'chat.update', token, {
              channel: message.room,
              ts: card.updateTs,
              text,
              blocks,
            }).pipe(Effect.as([])),
      ).pipe(
        // 消された投稿は書き直せず、送り直しても同じなので、この会話の配達を止めないよう諦める。
        Effect.mapError((error) =>
          error instanceof SlackApiError && undeliverableCodes.has(error.code)
            ? new Undeliverable({ reason: error.code })
            : error,
        ),
      )
    }
    const posted = postedParts.get(message.id) ?? []
    postedParts.set(message.id, posted)
    return Effect.forEach(
      // ファイルだけの答えには、空の本文を投稿しない。
      message.body === '' && message.attachments.length > 0 ? [] : renderOutbound(message),
      (text, index) =>
        index < posted.length
          ? Effect.void
          : Effect.flatMap(options.botToken, (token) =>
              callSlack(options.apiBase ?? defaultApiBase, 'chat.postMessage', token, {
                channel: message.room,
                ...(message.threadRoot !== undefined && { thread_ts: message.threadRoot }),
                text,
                ...(message.kind === 'notice' && { blocks: noticeBlocks(text, index === 0) }),
                unfurl_links: false,
                unfurl_media: false,
              }),
            ).pipe(
              Effect.flatMap(({ ts }) =>
                ts === undefined
                  ? Effect.fail(new Error('slack chat.postMessage: no ts'))
                  : Effect.sync(() => void posted.push(ts)),
              ),
            ),
      { discard: true },
    ).pipe(
      Effect.andThen(
        Effect.forEach(
          message.attachments,
          (file, index) =>
            index < (uploadedFiles.get(message.id) ?? 0)
              ? Effect.void
              : Effect.flatMap(options.botToken, (token) =>
                  uploadFile(options.apiBase ?? defaultApiBase, token, message, file),
                ).pipe(
                  Effect.tap(() => Effect.sync(() => uploadedFiles.set(message.id, index + 1))),
                ),
          { discard: true },
        ),
      ),
      Effect.map(() => [...posted]),
      Effect.tap(() =>
        Effect.sync(() => {
          postedParts.delete(message.id)
          uploadedFiles.delete(message.id)
        }),
      ),
      // bot が外された会話や、送る権限の無い app には、直すまで何度送っても届かない。
      Effect.mapError((error) =>
        error instanceof SlackApiError &&
        (error.code === 'not_in_channel' || error.code === 'missing_scope')
          ? new Undeliverable({ reason: error.code })
          : error,
      ),
      // 送り直されない送信メッセージの覚えは、Host が動く間たまり続けるので捨てる。
      Effect.tapError((error) =>
        error instanceof Undeliverable
          ? Effect.sync(() => {
              postedParts.delete(message.id)
              uploadedFiles.delete(message.id)
            })
          : Effect.void,
      ),
    )
  }
}
