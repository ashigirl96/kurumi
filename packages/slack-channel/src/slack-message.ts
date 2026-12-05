import type { AttachmentRef } from '@kurumi/agent-runtime/attachments'
import { z } from 'zod'

export const SlackFile = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  title: z.string().optional(),
  mimetype: z.string().optional(),
  size: z.number().optional(),
  mode: z.string().optional(),
  is_external: z.boolean().optional(),
  is_hidden_by_limit: z.boolean().optional(),
  is_tombstoned: z.boolean().optional(),
})

/** 読めないと分かるものだけ理由を付ける。Slack Connect の制限などは、取り込むときに `files.info` が答える */
const unreadableReason = (file: z.infer<typeof SlackFile>) =>
  file.is_external || file.mode === 'external'
    ? '外部サービスのファイルで、Slack からは取り込めません'
    : file.is_hidden_by_limit || file.mode === 'hidden_by_limit'
      ? 'Slack の無料プランの上限で隠されています'
      : file.is_tombstoned || file.mode === 'tombstone'
        ? '削除されたファイルです'
        : undefined

export const toAttachments = (files: readonly z.infer<typeof SlackFile>[]) =>
  files.map((file): AttachmentRef => {
    const unavailable = unreadableReason(file)
    return {
      name: file.name ?? file.title ?? 'file',
      type: file.mimetype ?? 'application/octet-stream',
      ref: file.id,
      ...(file.size !== undefined && { size: file.size }),
      ...(unavailable !== undefined && { unavailable }),
    }
  })

export const unescapeEntities = (text: string) =>
  text.replace(/&(lt|gt|amp);/g, (_, name: string) => ({ lt: '<', gt: '>', amp: '&' })[name] ?? '')

export const UserInfo = z.object({
  user: z.object({
    name: z.string(),
    real_name: z.string().optional(),
    profile: z.object({ display_name: z.string().optional() }).optional(),
  }),
})
