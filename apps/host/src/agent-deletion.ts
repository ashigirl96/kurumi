import type { openConnections } from '@kurumi/connections/store'
import { AgentNotFound, AgentRejected } from '@kurumi/host-api'
import { Effect } from 'effect'

import type { AgentSandbox } from './agent-sandbox/service.ts'
import type { KurumiDb } from './db/kurumi-db.ts'
import type { Revocations } from './execution/revocation.ts'
import { removeAgentStorage } from './home.ts'

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

export type AgentDeletionOperations = {
  /** `name` の Agent の持ち物と権限を消す。Run か Shell が（準備中を含め）動いているか、Default Agent なら断る */
  readonly deleteAgent: (name: string) => Effect.Effect<void, AgentNotFound | AgentRejected>
}

/**
 * Agent の削除。削除中の印を永続の記録に残してから、Grant・Agent Sandbox・置き場・行の順に消す。
 * どの段階で落ちても印が残り、起動のたびに続きを進める。どの段階も、やり直しても同じ終わりに着く
 */
export const makeAgentDeletion = ({
  home,
  db,
  store,
  sandbox,
  revocations,
}: {
  readonly home: string
  readonly db: KurumiDb
  readonly store: Pick<ReturnType<typeof openConnections>, 'revokeAll'>
  readonly sandbox: (typeof AgentSandbox)['Service']
  readonly revocations: Revocations
}) => {
  // 消している最中の Agent。同じ Agent の削除を重ねて進めない
  const inFlight = new Set<string>()
  // Agent Sandbox を消せなかった、消した Agent。Host の次の起動の後片付けまで、状態に出す
  const uncleaned = new Set<string>()

  const proceed = (id: string) =>
    Effect.gen(function* () {
      // Grant を外して Credential Gateway を止めるのは、Docker の成否より先で、それに頼らない
      yield* Effect.sync(() =>
        revocations.revoking(
          () => [id],
          () => store.revokeAll(id),
        ),
      )
      // 後片付けの対象は、名前ではなく、Agent を作った 1 回ごとの識別子の名札で決める
      yield* sandbox
        .clearAgent(id)
        .pipe(
          Effect.catch((e) =>
            Effect.sync(() => void uncleaned.add(id)).pipe(
              Effect.andThen(
                Effect.logWarning(`could not remove the agent sandboxes of agent ${id}`, e),
              ),
            ),
          ),
        )
      const sessions = db.sessionIdsOfAgent(id)
      yield* Effect.tryPromise(() => removeAgentStorage(home, id, sessions))
      yield* Effect.try(() => db.deleteAgent(id))
    }).pipe(Effect.ensuring(Effect.sync(() => void inFlight.delete(id))), Effect.uninterruptible)

  const deleteAgent: AgentDeletionOperations['deleteAgent'] = (name) =>
    Effect.gen(function* () {
      // 断る確認と削除中の印は、Run と Shell の開始が割り込めない 1 つの同期の区間で行う
      const id = yield* Effect.try({
        try: () => {
          const record = db.agentRecord(name)
          if (record === undefined) return undefined
          if (inFlight.has(record.id)) throw new Error(`Agent ${name} is already being deleted`)
          if (!record.deleting) {
            if (db.defaultAgentId() === record.id)
              throw new Error(
                `Agent ${name} is the Default Agent; make another Agent the default first`,
              )
            if (revocations.hasLive(record.id))
              throw new Error(
                `Agent ${name} has a Run or Shell running or preparing; stop it first`,
              )
            db.markAgentDeleting(record.id)
          }
          inFlight.add(record.id)
          return record.id
        },
        catch: (e) => new AgentRejected({ message: messageOf(e) }),
      })
      if (id === undefined) yield* new AgentNotFound({ name })
      else
        yield* proceed(id).pipe(
          Effect.mapError(
            (e) =>
              new AgentRejected({
                message: `deleting Agent ${name} stopped: ${messageOf(e)}; it accepts nothing meanwhile, and the deletion continues when it is deleted again or at the next Host start`,
              }),
          ),
        )
    })

  /** Host の起動のたびに、API を開く前に呼ぶ。進められなくても起動は止めず、その Agent は削除中のまま何も受け付けない */
  const resumeAll = Effect.suspend(() =>
    Effect.forEach(
      db.deletingAgentIds(),
      (id) =>
        Effect.sync(() => void inFlight.add(id)).pipe(
          Effect.andThen(proceed(id)),
          Effect.catch((e) => Effect.logWarning(`could not finish deleting agent ${id}`, e)),
        ),
      { discard: true },
    ),
  )

  /** 消せずに残った Agent Sandbox のうち、Session の名札を持たないもの（Run の分は Session の名札で数える） */
  const leftoverShells: Effect.Effect<number | 'unknown'> = Effect.gen(function* () {
    let total = 0
    for (const id of uncleaned) {
      const n = yield* sandbox.shellLeftovers(id)
      if (n === 0) uncleaned.delete(id)
      total += n
    }
    return total
  }).pipe(Effect.orElseSucceed(() => 'unknown' as const))

  return { deleteAgent, resumeAll, leftoverShells }
}
