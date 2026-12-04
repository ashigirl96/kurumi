/** 利用者に、そのまま見せてよい失敗。終了コードは 1 */
export class UserError extends Error {}

/** 1 以上の整数の文字列だけを数にし、それ以外は refusal で断る */
export const positiveInt = (value: string, refusal: string) => {
  if (!/^[1-9][0-9]*$/.test(value)) throw new UserError(refusal)
  return Number(value)
}
