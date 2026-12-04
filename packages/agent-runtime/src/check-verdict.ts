/** Host が見た事実か、本文の値から決めた、確認の失敗。Host から runtime へ渡る唯一の型 */
export type CheckFailure =
  /** Credential Gateway が断った。`refusal` は断りの種類 */
  | { readonly kind: 'refused'; readonly refusal: string }
  /** 送り始めたが、結果を得られなかった */
  | { readonly kind: 'unknown' }
  /** 上流が 5xx か 429 を返した */
  | { readonly kind: 'upstream'; readonly status: number }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'sandbox-failed' }
  | { readonly kind: 'unassigned' }
  | { readonly kind: 'no-connector' }
  /** 本文が投げた。`message` は 1 行目の 200 字まで。登録の前の試しでエージェントに返すだけで、列にも知らせにも入れない */
  | { readonly kind: 'threw'; readonly message: string }
  | { readonly kind: 'bad-result' }
  /** 確認を始めた後で Host が止まった */
  | { readonly kind: 'interrupted' }

export type CheckVerdict =
  | { readonly kind: 'wake'; readonly note?: string }
  | { readonly kind: 'quiet' }
  | { readonly kind: 'failed'; readonly failure: CheckFailure }

/** Host に頼む確認。持ち主は、予定の回か、登録の前の試しを流している Turn */
export type CheckJob = {
  readonly owner:
    | { readonly kind: 'occurrence'; readonly occurrenceId: number }
    | { readonly kind: 'trial'; readonly turnId: number }
  readonly agent: string
  readonly connection: string
  readonly script: string
  /** ISO の時刻 */
  readonly input: { readonly now: string; readonly since: string }
}

/** `check_failure` の列の値。`threw` の message は列に入れない */
export const failureText = (failure: CheckFailure) =>
  failure.kind === 'refused'
    ? `refused:${failure.refusal}`
    : failure.kind === 'upstream'
      ? `upstream:${failure.status}`
      : failure.kind
