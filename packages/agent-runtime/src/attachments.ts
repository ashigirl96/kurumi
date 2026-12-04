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

/** DB の JSON を読む唯一の入口。列の型変換と、生の SQL の結果が通る */
export const parseAttachments = <T extends AttachmentRef | OutboundAttachment>(
  schema: z.ZodType<T>,
  json: string | null,
): readonly T[] | null => (json === null ? null : z.array(schema).parse(JSON.parse(json)))
