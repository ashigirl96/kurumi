import { Effect } from 'effect'

import { type ConversationPlace, postTarget } from '../conversation-place.ts'
import { type Actor, occurrenceDetailsOf } from '../schedule/store.ts'
import type { InboundRow } from '../store.ts'

export type OccurrenceInput = {
  readonly kind: 'occurrence'
  readonly occurrenceId: number
  /** ターンの束に入る、予定の回の受信の行 */
  readonly message: InboundRow
  readonly registrant: Actor
  readonly request: string
  /** 予定の時刻。予定の時間帯で書いた文字列 */
  readonly scheduledAt: string
  readonly checkNote?: string
}

/** ターンが何で起きたか。受信の行の `occurrenceId` は、ここで 1 度だけ読む */
export type TurnInput =
  | { readonly kind: 'conversation'; readonly messages: readonly InboundRow[] }
  | OccurrenceInput

export const inboundOf = (input: TurnInput): readonly InboundRow[] =>
  input.kind === 'conversation' ? input.messages : [input.message]

/** 予定の回は 1 つだけで始まるので、束の中の予定の回の行がターンの入力になる */
export const turnInputOf = (rows: readonly InboundRow[]) =>
  Effect.gen(function* () {
    const message = rows.find((row) => row.occurrenceId !== null)
    if (message?.occurrenceId == null)
      return { kind: 'conversation', messages: rows } satisfies TurnInput
    const details = yield* occurrenceDetailsOf(message.occurrenceId)
    return {
      kind: 'occurrence',
      occurrenceId: message.occurrenceId,
      message,
      registrant: { name: message.senderName, id: message.sender, isUser: message.fromUser },
      request: message.body,
      scheduledAt: details?.scheduledAt ?? '',
      ...(details?.checkNote ? { checkNote: details.checkNote } : {}),
    } satisfies OccurrenceInput
  })

export type TurnPlan = {
  /** 途中の受信の押し込みを受けるか */
  readonly acceptsPush: boolean
  /** 承認をチャットで尋ねるか */
  readonly interactive: boolean
  /** 作業中の表示を付ける発言の id */
  readonly indicatorAnchor: string | undefined
  /** 途中の送信を許すか */
  readonly midTurnSend: boolean
}

type Planned =
  | {
      readonly kind: 'conversation'
      readonly messages: readonly Pick<InboundRow, 'platformMessageId' | 'wakes'>[]
    }
  | { readonly kind: 'occurrence' }

const anchorOf = (input: Planned, place: ConversationPlace) => {
  if (input.kind === 'conversation' && input.messages.length === 0) return undefined
  if (place.kind !== 'parent') return postTarget(place)
  // 予定の回には、本流に付ける発言が無い。
  if (input.kind === 'occurrence') return undefined
  return (input.messages.findLast((row) => row.wakes) ?? input.messages.at(-1))?.platformMessageId
}

/** ターンの中の振る舞いを、入力と場所から 1 か所で決める */
export const planTurn = (input: Planned, place: ConversationPlace): TurnPlan => ({
  acceptsPush: input.kind === 'conversation',
  interactive: input.kind === 'conversation',
  indicatorAnchor: anchorOf(input, place),
  midTurnSend: place.kind !== 'unrooted',
})
