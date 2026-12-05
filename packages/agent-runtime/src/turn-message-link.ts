import { Effect } from 'effect'

import { type MessageLinkRead, MessageUnreadable, type ReadScope } from './message-link.ts'
import { type AgentRuntimeDb, type ConversationRow, conversationFacts } from './store.ts'
import { type AttachmentStaging, stageAttachments } from './turn-attachments.ts'

export type LinkRead = { readonly text: string } | { readonly error: string }

/** 利用者のみの会話（スレッドは親の会話に従う）はどの部屋も読め、それ以外は自分の部屋だけ読める */
const scopeOf = (conversation: ConversationRow) =>
  conversationFacts(conversation).pipe(
    Effect.map(({ access }): ReadScope =>
      access === 'user' ? { kind: 'any' } : { kind: 'room', room: conversation.room },
    ),
  )

/**
 * リンク先を、エージェントに返す JSON にする。1 件の添付は受信の添付と同じ取り込みでターンの置き場に置き、
 * スレッドとチャンネルは添付の参照だけを返す。
 */
export const readLinkedMessage = (
  staging: AttachmentStaging,
  conversation: ConversationRow,
  request: Omit<MessageLinkRead, 'scope'>,
): Effect.Effect<LinkRead, never, AgentRuntimeDb> =>
  Effect.gen(function* () {
    const readMessageLink = staging.channels[conversation.channel]?.readMessageLink
    if (readMessageLink === undefined)
      return { error: 'このチャットでは、メッセージのリンクを読めません' }
    const messages = yield* readMessageLink({ ...request, scope: yield* scopeOf(conversation) })
    const show = (m: (typeof messages)[number]) => ({
      sender: { id: m.sender, name: m.senderName },
      postedAt: m.postedAt.toISOString(),
      text: m.body,
    })
    if (request.read !== 'message')
      return {
        text: JSON.stringify({
          messages: messages.map((m) => ({
            ...show(m),
            link: m.link,
            ...(m.attachments?.length && { attachments: m.attachments }),
          })),
        }),
      }
    const [message] = messages
    const attachments = yield* stageAttachments(
      staging,
      conversation,
      `link-${crypto.randomUUID()}`,
      message!.attachments ?? [],
    )
    return {
      text: JSON.stringify({
        ...show(message!),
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
