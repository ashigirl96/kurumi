import { mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { Effect } from 'effect'

import {
  AttachmentUnavailable,
  type FetchAttachment,
  maxAttachmentBytes,
  safeFileName,
} from './attachments.ts'
import { containerAttachmentsDir } from './sandbox.ts'
import type { ConversationRow, InboundRow } from './store.ts'

export type AttachmentStaging = {
  /** このターンの置き場。ターンの終わりに消えるので、ここの持ち主はターン 1 つ */
  readonly dir: string
  readonly fetchers: Readonly<Record<string, FetchAttachment>>
}

/** 参照だけ・理由つき・読めるパスつきの 3 通り */
export type PromptAttachment = {
  readonly name: string
  readonly type: string
  readonly ref: string
  readonly path?: string
  readonly unavailable?: string
}

const failedToFetch = '取り込みに失敗しました'

/**
 * ターンが受け取る行の添付を、エージェントに見せる形にする。中身を取り込むのは、許された人の発言の、
 * 加わる前の発言でも取り込めないと分かっているものでもない添付だけ。
 */
export const stageAttachments = (
  staging: AttachmentStaging,
  conversation: Pick<ConversationRow, 'channel' | 'agent'>,
  row: Pick<InboundRow, 'id' | 'attachments'>,
  allowed: boolean,
): Effect.Effect<readonly PromptAttachment[]> =>
  Effect.forEach(row.attachments ?? [], (attachment, index) =>
    Effect.gen(function* () {
      const shown = { name: attachment.name, type: attachment.type, ref: attachment.ref }
      if (!allowed || attachment.earlier) return shown
      if (attachment.unavailable !== undefined)
        return { ...shown, unavailable: attachment.unavailable }
      const fetchAttachment = staging.fetchers[conversation.channel]
      if (fetchAttachment === undefined)
        return { ...shown, unavailable: 'このチャットでは添付ファイルを取り込めません' }
      const folder = `${row.id}-${index}`
      const dest = join(staging.dir, folder, safeFileName(attachment.name))
      return yield* Effect.tryPromise(() => mkdir(dirname(dest), { recursive: true })).pipe(
        Effect.andThen(
          fetchAttachment(attachment, dest, maxAttachmentBytes, conversation.agent).pipe(
            Effect.timeout('90 seconds'),
          ),
        ),
        Effect.as({
          ...shown,
          path: `${containerAttachmentsDir}/${folder}/${safeFileName(attachment.name)}`,
        }),
        Effect.catch((error) =>
          Effect.tryPromise(() =>
            rm(join(staging.dir, folder), { recursive: true, force: true }),
          ).pipe(
            Effect.ignore,
            Effect.as({
              ...shown,
              unavailable: error instanceof AttachmentUnavailable ? error.reason : failedToFetch,
            }),
          ),
        ),
      )
    }),
  )
