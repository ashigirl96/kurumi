import {
  AttachmentUnavailable,
  type AttachmentRef,
  TooLarge,
  writeCapped,
} from '@kurumi/agent-runtime/attachments'
import { Effect } from 'effect'
import { z } from 'zod'

import {
  SlackApiError,
  type SlackApiOptions,
  type Token,
  defaultApiBase,
  readSlack,
} from './deliver.ts'

/** Slack は、トークンを付けてよい先を https の files.slack.com に決めている（docs.slack.dev の Working with files） */
export const isSlackFileUrl = (url: URL) =>
  url.protocol === 'https:' && url.hostname === 'files.slack.com'

const maxRedirects = 5

const FileInfo = z.object({
  file: z.object({
    url_private_download: z.string().optional(),
    size: z.number().optional(),
    mode: z.string().optional(),
    is_external: z.boolean().optional(),
  }),
})

const botNotMember =
  'その会話に、この Agent の bot が参加していません。読ませるには、bot をそのチャンネルに招いてください'

export const messageMissing = 'メッセージが見つかりません（削除されたか、リンクが違います）'

// 非公開チャンネルでは、参加していない bot に Slack は会話が無いと答える。
const failureReasons: Readonly<Record<string, string>> = {
  not_in_channel: botNotMember,
  channel_not_found: botNotMember,
  not_visible: botNotMember,
  thread_not_found: messageMissing,
  file_not_found: 'ファイルが見つかりません（削除されたか、この Agent から見えません）',
  missing_scope: 'Slack の app に、この読み取りに要る権限がありません（missing_scope）',
}

/** bot のトークンで読んだときの Slack のエラーコードを、エージェントに返す理由の文にする */
export const failureReason = (code: string) =>
  failureReasons[code] ?? `Slack が ${code} を返しました`

const tooLarge = (maxBytes: number) =>
  new AttachmentUnavailable({ reason: `${maxBytes / 1024 / 1024} MiB の上限を超えています` })

/** API の宛先を既定から差し替えたとき（開発の偽の Slack）は、その宛先にもトークンを付ける */
export const makeSlackFetchAttachment = (
  options: { botToken: Token } & SlackApiOptions,
): ((ref: AttachmentRef, dest: string, maxBytes: number) => Effect.Effect<void, unknown>) => {
  const fakeOrigin =
    options.apiBase === undefined || options.apiBase === defaultApiBase
      ? undefined
      : new URL(options.apiBase).origin
  const allowUrl = (url: URL) => isSlackFileUrl(url) || url.origin === fakeOrigin
  return (ref, dest, maxBytes) =>
    Effect.gen(function* () {
      const token = yield* options.botToken
      const { file } = yield* readSlack(
        options.apiBase ?? defaultApiBase,
        'files.info',
        token,
        { file: ref.ref },
        FileInfo,
      ).pipe(
        Effect.mapError((error) =>
          error instanceof SlackApiError
            ? new AttachmentUnavailable({ reason: failureReason(error.code) })
            : error,
        ),
      )
      if (file.is_external || file.mode === 'external' || file.url_private_download === undefined)
        return yield* new AttachmentUnavailable({
          reason: '外部サービスのファイルで、Slack からは取り込めません',
        })
      if (file.size !== undefined && file.size > maxBytes) return yield* tooLarge(maxBytes)
      const start = new URL(file.url_private_download)
      return yield* Effect.tryPromise({
        try: async (signal) => {
          let url = start
          for (let hop = 0; ; hop++) {
            if (hop > maxRedirects || !allowUrl(url))
              throw new AttachmentUnavailable({
                reason: 'Slack のファイルの置き場ではない先へ転送されました',
              })
            const response = await fetch(url, {
              headers: { authorization: `Bearer ${token}` },
              redirect: 'manual',
              signal,
            })
            const location = response.headers.get('location')
            if (response.status >= 300 && response.status < 400 && location) {
              url = new URL(location, url)
              continue
            }
            if (response.status === 403 || response.status === 404)
              throw new AttachmentUnavailable({
                reason: `Slack がダウンロードを断りました（${response.status}）`,
              })
            if (!response.ok || response.body === null)
              throw new Error(`slack download: ${response.status}`)
            // files:read が無いと、Slack は中身でなくログインの HTML を返す。
            if (
              response.headers.get('content-type')?.startsWith('text/html') &&
              !ref.type.startsWith('text/html')
            )
              throw new AttachmentUnavailable({
                reason: 'Slack の app に files:read の権限が無いようです',
              })
            if (Number(response.headers.get('content-length') ?? 0) > maxBytes) throw new TooLarge()
            await writeCapped(response.body, dest, maxBytes)
            return
          }
        },
        catch: (error) =>
          error instanceof TooLarge
            ? tooLarge(maxBytes)
            : error instanceof Error
              ? error
              : new Error(String(error)),
      })
    }).pipe(Effect.timeout('60 seconds'))
}
