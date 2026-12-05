import { mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { Effect } from 'effect'

import {
  type AttachmentRef,
  AttachmentUnavailable,
  maxAttachmentBytes,
  safeFileName,
} from '../attachments.ts'
import type { ChannelPort } from '../channel/port.ts'
import { containerAttachmentsDir } from '../sandbox/agent-sandbox.ts'
import type { ConversationRow } from '../store.ts'

export type AttachmentStaging = {
  /** このターンの置き場。ターンの終わりに消えるので、ここの持ち主はターン 1 つ */
  readonly dir: string
  readonly channels: Readonly<Record<string, ChannelPort>>
}

/** 理由つきか、読めるパスつきの 2 通り */
export type PromptAttachment = {
  readonly name: string
  readonly type: string
  readonly ref: string
  readonly path?: string
  readonly unavailable?: string
}

const failedToFetch = '取り込みに失敗しました'

/** 添付を、エージェントに見せる形にする。`folder` は置き場の中で、このターンの読み取りごとに違う名前にする */
export const stageAttachments = (
  staging: AttachmentStaging,
  conversation: Pick<ConversationRow, 'channel'>,
  folder: string,
  attachments: readonly AttachmentRef[],
): Effect.Effect<readonly PromptAttachment[]> =>
  Effect.forEach(attachments, (attachment, index) =>
    Effect.gen(function* () {
      const shown = { name: attachment.name, type: attachment.type, ref: attachment.ref }
      if (attachment.unavailable !== undefined)
        return { ...shown, unavailable: attachment.unavailable }
      const fetchAttachment = staging.channels[conversation.channel]?.fetchAttachment
      if (fetchAttachment === undefined)
        return { ...shown, unavailable: 'このチャットでは添付ファイルを取り込めません' }
      const place = `${folder}-${index}`
      const dest = join(staging.dir, place, safeFileName(attachment.name))
      return yield* Effect.tryPromise(() => mkdir(dirname(dest), { recursive: true })).pipe(
        Effect.andThen(
          fetchAttachment(attachment, dest, maxAttachmentBytes).pipe(Effect.timeout('90 seconds')),
        ),
        Effect.as({
          ...shown,
          path: `${containerAttachmentsDir}/${place}/${safeFileName(attachment.name)}`,
        }),
        Effect.catch((error) =>
          Effect.tryPromise(() =>
            rm(join(staging.dir, place), { recursive: true, force: true }),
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
