import { Data, type Effect } from 'effect'

import type { AttachmentRef } from './attachments.ts'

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
