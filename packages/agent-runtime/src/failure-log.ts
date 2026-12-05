import { Cause, Effect } from 'effect'

// 見回りは毎秒回るので、DB が使えない間に同じ失敗を毎回書くと、ログがディスクを埋める。
export const logFailureOnChange = (message: string) => {
  let last: string | undefined
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tap(() => Effect.sync(() => void (last = undefined))),
      Effect.catchCause((cause) => {
        const detail = Cause.pretty(cause)
        if (detail === last) return Effect.void
        last = detail
        return Effect.logError(message, cause)
      }),
    )
}
