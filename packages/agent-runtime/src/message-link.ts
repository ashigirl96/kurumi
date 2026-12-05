import { Data, Effect } from 'effect'

import type { AttachmentRef } from './attachments.ts'
import type { ConversationRow } from './store.ts'
import { type AttachmentStaging, stageAttachments } from './turn-attachments.ts'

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

export type LinkRead = { readonly text: string } | { readonly error: string }

/**
 * リンク先の 1 件を、エージェントに返す JSON にする。添付は受信の添付と同じ取り込みでターンの置き場に置く。
 * 呼んだ会話の利用許可や投稿した人では絞らず、読める範囲は Channel が決める。
 */
export const readLinkedMessage = (
  staging: AttachmentStaging,
  conversation: Pick<ConversationRow, 'channel'>,
  link: string,
): Effect.Effect<LinkRead> =>
  Effect.gen(function* () {
    const readMessageLink = staging.channels[conversation.channel]?.readMessageLink
    if (readMessageLink === undefined)
      return { error: 'このチャットでは、メッセージのリンクを読めません' }
    const message = yield* readMessageLink(link)
    const attachments = yield* stageAttachments(
      staging,
      conversation,
      `link-${crypto.randomUUID()}`,
      message.attachments ?? [],
    )
    return {
      text: JSON.stringify({
        sender: { id: message.sender, name: message.senderName },
        postedAt: message.postedAt.toISOString(),
        text: message.body,
        ...(attachments.length > 0 && { attachments }),
      }),
    }
  }).pipe(
    Effect.catch((error) =>
      error instanceof MessageUnreadable
        ? Effect.succeed({ error: error.reason })
        : Effect.logWarning(`read message link failed: ${String(error)}`).pipe(
            Effect.as({ error: 'メッセージを読めませんでした' }),
          ),
    ),
  )
