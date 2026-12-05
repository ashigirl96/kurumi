import { Data, type Effect } from 'effect'

import type { AttachmentRef } from './attachments.ts'

/** メッセージのリンクが指す 1 件。添付は受信の添付と同じ参照で、取り込みも同じ口を使う */
export type LinkedMessage = {
  readonly sender: string
  readonly senderName: string
  readonly postedAt: Date
  readonly body: string
  readonly attachments?: readonly AttachmentRef[]
  /** スレッドとチャンネルの読み取りでは、その発言のリンク。次の読み取りに渡せる */
  readonly link?: string
}

export type ReadMode = 'message' | 'thread' | 'channel'

/** 読める部屋。呼んだ会話の利用許可と部屋から Host が決め、エージェントには決めさせない */
export type ReadScope = { readonly kind: 'any' } | { readonly kind: 'room'; readonly room: string }

export type MessageLinkRead = {
  readonly link: string
  readonly read: ReadMode
  readonly limit: number
  readonly scope: ReadScope
}

/** ReadMessageLink が、読めないと分かったときに失敗させる。`reason` はそのままエージェントに見える */
export class MessageUnreadable extends Data.TaggedError('MessageUnreadable')<{
  readonly reason: string
}> {}

/** チャンネルのリンクを読む口。古い順に返し、`message` は 1 件。読めないと分かったら MessageUnreadable */
export type ReadMessageLink = (
  request: MessageLinkRead,
) => Effect.Effect<readonly LinkedMessage[], unknown>
