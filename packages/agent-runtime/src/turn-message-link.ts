import { Effect } from 'effect'

import { MessageUnreadable } from './message-link.ts'
import type { ConversationRow } from './store.ts'
import { type AttachmentStaging, stageAttachments } from './turn-attachments.ts'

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
