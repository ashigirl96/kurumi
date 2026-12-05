import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'

import { Data, type Effect } from 'effect'
import { z } from 'zod'

export const AttachmentRef = z.object({
  /** チャットサービスでの名前。表示用で、パスには使わない */
  name: z.string(),
  /** MIME type */
  type: z.string(),
  /** チャットサービスで引き直す参照。Slack は file id */
  ref: z.string(),
  size: z.number().optional(),
  /** チャンネルが、取り込めないと分かった理由 */
  unavailable: z.string().optional(),
  /** スレッドに加わる前の発言に付いていた。中身は取り込まない */
  earlier: z.literal(true).optional(),
})
export type AttachmentRef = z.infer<typeof AttachmentRef>

export const OutboundAttachment = z.object({
  name: z.string(),
  type: z.string(),
  /** Host の送信の置き場（`<agentDir>/outbox`）の中の相対パス。配達の結末で消す */
  staged: z.string(),
})
export type OutboundAttachment = z.infer<typeof OutboundAttachment>

/** FetchAttachment が、中身を取れないと分かったときに失敗させる。`reason` はそのままエージェントに見える */
export class AttachmentUnavailable extends Data.TaggedError('AttachmentUnavailable')<{
  readonly reason: string
}> {}

/**
 * チャンネルの添付ファイルの取り込み口。`dest`（親のディレクトリは作ってある）へ、`maxBytes` を超えない中身を書く。
 * 取れないと分かったら AttachmentUnavailable で、それ以外の失敗は「取り込みに失敗した」と見せる。
 */
export type FetchAttachment = (
  ref: AttachmentRef,
  dest: string,
  maxBytes: number,
) => Effect.Effect<void, unknown>

/** メッセージのリンクが指す 1 件。添付は受信の添付と同じ参照で、取り込みも同じ口を使う */
export type LinkedMessage = {
  readonly sender: string
  readonly senderName: string
  readonly postedAt: Date
  readonly body: string
  readonly attachments?: readonly AttachmentRef[]
}

/** ReadMessageLink が、読めないと分かったときに失敗させる。`reason` はそのままエージェントに見える */
export class MessageUnreadable extends Data.TaggedError('MessageUnreadable')<{
  readonly reason: string
}> {}

/** チャンネルのメッセージのリンクを読む口。読めないと分かったら MessageUnreadable */
export type ReadMessageLink = (link: string) => Effect.Effect<LinkedMessage, unknown>

export const maxAttachmentBytes = 25 * 1024 * 1024

export const maxAttachmentsPerMessage = 10

export const safeFileName = (name: string) => {
  const base = name.split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/^\.+/, '')
    .slice(-100)
    .trim()
  return cleaned === '' ? 'file' : cleaned
}

export class TooLarge extends Error {}

/** `maxBytes` を超えた時点で読むのを止め、書きかけのファイルを消して TooLarge で失敗する */
export const writeCapped = async (
  chunks: AsyncIterable<Uint8Array>,
  dest: string,
  maxBytes: number,
) => {
  const out = createWriteStream(dest)
  let total = 0
  try {
    for await (const chunk of chunks) {
      total += chunk.byteLength
      if (total > maxBytes) throw new TooLarge(`over ${maxBytes} bytes`)
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve))
    }
    await new Promise<void>((resolve, reject) =>
      out.end((e?: Error | null) => (e ? reject(e) : resolve())),
    )
  } catch (error) {
    out.destroy()
    await rm(dest, { force: true })
    throw error
  }
}

export const parseAttachments = <T extends AttachmentRef | OutboundAttachment>(
  schema: z.ZodType<T>,
  json: string | null,
): readonly T[] | null => (json === null ? null : z.array(schema).parse(JSON.parse(json)))
