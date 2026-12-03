import { Deferred, Duration, Effect, Exit } from 'effect'

import type { ApprovalPort, ApprovalResult, PendingApproval } from './request.ts'

/** 利用者に見せる側。Slack の DM など。`settle` は、表示を結果に書き換える（失敗しても承認の結果は変わらない） */
export type ApprovalView = {
  readonly show: (pending: PendingApproval) => Effect.Effect<void, Error>
  readonly settle: (pending: PendingApproval, result: ApprovalResult) => Effect.Effect<void>
}

export const approvalTimeout: Duration.Input = '15 minutes'

/**
 * 待っている Approval Request の表。`answer` は、待っている 1 つの答えを 1 回だけ完了させ、完了できたときだけ true を返す。
 * 時間切れも同じ口で完了させるので、時間切れの後の答えは false になる。
 */
export const makeApprovals = (o: {
  readonly view: ApprovalView
  readonly timeout?: Duration.Input
}) => {
  const timeout = o.timeout ?? approvalTimeout
  const waiting = new Map<string, Deferred.Deferred<ApprovalResult>>()
  const port: ApprovalPort = {
    request: (request, shown, ended) =>
      Effect.gen(function* () {
        const pending: PendingApproval = {
          ...request,
          expiresAt: new Date(Date.now() + Duration.toMillis(Duration.fromInputUnsafe(timeout))),
        }
        const answer = yield* Deferred.make<ApprovalResult>()
        waiting.set(pending.id, answer)
        const wait = Effect.gen(function* () {
          yield* o.view.show(pending)
          yield* shown
          const expire = Effect.sleep(timeout).pipe(
            Effect.andThen(Deferred.succeed(answer, { answer: 'unanswered', why: 'timeout' })),
            Effect.andThen(Deferred.await(answer)),
          )
          return yield* Effect.raceFirst(Deferred.await(answer), expire)
        })
        return yield* wait.pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              waiting.delete(pending.id)
              if (exit._tag === 'Success') return o.view.settle(pending, exit.value)
              // 表示できなかったときは何も出ていないので、書き換えない
              return Exit.hasInterrupts(exit)
                ? o.view.settle(pending, { answer: 'unanswered', why: ended?.() ?? 'turn-ended' })
                : Effect.void
            }),
          ),
        )
      }),
  }
  return {
    port,
    answer: (id: string, answer: 'approved' | 'denied', by: string): Effect.Effect<boolean> => {
      const d = waiting.get(id)
      return d ? Deferred.succeed(d, { answer, by, at: new Date() }) : Effect.succeed(false)
    },
  }
}
