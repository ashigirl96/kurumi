import type { FetchAttachment } from '../attachments.ts'
import type { WorkingIndicator } from './indicator.ts'
import type { ReadMessageLink } from './message-link.ts'
import type { Deliver } from './outbound.ts'

/** Agent が 1 つの Channel に持つ口。Agent ごとに別の app を持てるよう、Runtime は Agent の設定から引く */
export type ChannelPort = {
  readonly deliver: Deliver
  /** 無ければ、その Channel の会話に作業中の表示を出さない */
  readonly indicator?: WorkingIndicator
  /** 無ければ、その Channel の添付は、取り込めない理由つきで見せる */
  readonly fetchAttachment?: FetchAttachment
  /** 無ければ、その Channel の会話からはメッセージのリンクを読めない */
  readonly readMessageLink?: ReadMessageLink
}
