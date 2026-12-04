import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { Deferred, type Duration, Effect, type Scope } from 'effect'

import { postTarget, placeOf } from './conversation-place.ts'
import { consolidationPolicy } from './gate.ts'
import { consolidationState, insertConsolidation, historySince } from './maintenance-store.ts'
import { backupMemory, copyBackupTo, mergeMemory } from './memory.ts'
import type { ConversationId } from './schema.ts'
import { makeSessionDirs, newSessionRow, removeSessionDir } from './session-setup.ts'
import { type SessionRow, findLastCompletedTurn, getSession, insertSession } from './store.ts'
import { type AgentConfig, type TurnControl, type TurnDeps, runMaintenanceTurn } from './turn.ts'

export type MaintenanceConfig = {
  /** Memory の統合が要るかを状態から確かめる間隔 */
  readonly interval?: Duration.Input
  readonly timeout?: Duration.Input
  /** 今の時刻（ms）を返す時計。既定は `Date.now` */
  readonly now?: () => number
  /** Memory を統合する夜の始まりの、ホストのローカル時間の時（0〜23）。毎日この時刻を過ぎた後の最初の整理で 1 回行う。指定しなければ Memory は統合しない */
  readonly nightHour?: number
  /** 1 回の Memory の統合に渡す発言の上限。超えた分は次の統合で読む */
  readonly consolidationLimit?: number
}

const defaultMaintenanceTimeout: Duration.Input = '5 minutes'
const defaultConsolidationLimit = 500

/** `now` 以前で最も新しい、ローカル時間の `hour` 時 */
const lastNightStart = (now: number, hour: number) => {
  const start = new Date(now)
  start.setHours(hour, 0, 0, 0)
  if (start.getTime() > now) start.setDate(start.getDate() - 1)
  return start.getTime()
}

export const makeMaintenance = (deps: {
  readonly agents: ReadonlyMap<string, AgentConfig>
  readonly config: MaintenanceConfig | undefined
  readonly scope: Scope.Scope
  readonly turnDeps: Omit<TurnDeps, 'agent'>
  readonly whenSlotIsSpare: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}) => {
  const { agents, config, scope, turnDeps, whenSlotIsSpare } = deps
  const maintenanceRuns = new Map<
    string,
    { readonly stop: Deferred.Deferred<'stopped' | 'timeout'>; readonly agent: string }
  >()
  const maintenanceNow = config?.now ?? Date.now

  const maintenanceDeps = (agent: AgentConfig) => ({
    ...turnDeps,
    agent,
    policy: consolidationPolicy,
    turnTimeout: config?.timeout ?? defaultMaintenanceTimeout,
  })

  // 整理の Session は終えた行で作るので、会話の今の Session と取り違えない。置き場所はターンの後で捨てる。
  const withMaintenanceSession = <A, E, R>(
    agentName: string,
    agent: AgentConfig,
    conversationId: ConversationId,
    use: (session: SessionRow, control: TurnControl) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const created = { ...newSessionRow(conversationId), status: 'ended' } as const
      yield* insertSession(created)
      const session = (yield* getSession(created.id))!
      const control: TurnControl = {
        stop: yield* Deferred.make<'stopped' | 'timeout'>(),
        accept: undefined,
      }
      maintenanceRuns.set(session.id, { stop: control.stop, agent: agentName })
      return yield* makeSessionDirs(agent, session).pipe(
        Effect.andThen(use(session, control)),
        Effect.ensuring(
          Effect.sync(() => void maintenanceRuns.delete(session.id)).pipe(
            Effect.andThen(removeSessionDir(agent, session)),
          ),
        ),
      )
    })

  const consolidating = new Set<string>()

  const runConsolidation = (agentName: string, agent: AgentConfig, night: number) =>
    Effect.gen(function* () {
      // 見回りが判定してから枠が空くまでの間に、今夜の統合が記録されていることがある。
      const { from, lastAttempt } = yield* consolidationState(agentName)
      if (lastAttempt >= night) return
      const { sources, position } = yield* historySince(
        agentName,
        from,
        config?.consolidationLimit ?? defaultConsolidationLimit,
      )
      const sessionOwner = sources.at(-1)?.conversation
      if (!sessionOwner) return
      const startedAt = new Date(maintenanceNow())
      const backup = yield* Effect.promise(() => backupMemory(agent.dir, startedAt.getTime()))
      const scratch = join(agent.dir, 'memory-merge')
      const workspaceDir = join(scratch, 'work')
      yield* Effect.promise(async () => {
        await rm(scratch, { recursive: true, force: true })
        await copyBackupTo(agent.dir, backup, workspaceDir)
      })
      const completed = yield* withMaintenanceSession(
        agentName,
        agent,
        sessionOwner.id,
        (session, control) =>
          runMaintenanceTurn(maintenanceDeps(agent), session, control, {
            workspaceDir,
            sources: sources.map(({ conversation, messages }) => ({
              conversation: conversation.name ?? conversation.room,
              thread: postTarget(placeOf(conversation.threadRoot)),
              messages,
            })),
          }).pipe(
            Effect.andThen(findLastCompletedTurn(session.id)),
            Effect.map((turn) => turn !== undefined),
          ),
      )
      // 合わせが壊れたときは、通常のターンが書いた Memory を触らない側に倒す。
      const merged = completed
        ? yield* Effect.promise(() => mergeMemory(agent.dir, backup, workspaceDir)).pipe(
            Effect.catchCause(() => Effect.succeed(undefined)),
          )
        : undefined
      yield* Effect.promise(() => rm(scratch, { recursive: true, force: true }))
      yield* insertConsolidation({
        agent: agentName,
        backup,
        outcome:
          merged === undefined ? 'failed' : merged.conflicts.length === 0 ? 'merged' : 'conflicted',
        conflicts: JSON.stringify(merged?.conflicts ?? []),
        lastInboundId: position.inbound,
        lastOutboundId: position.outbound,
        startedAt,
        endedAt: new Date(maintenanceNow()),
      })
    })

  // 夜の始まりより前に整理した Agent だけが対象で、止まっていた間に夜が過ぎても、次に起きたときに行う。
  const sweepConsolidation = Effect.gen(function* () {
    const nightHour = config?.nightHour
    if (nightHour === undefined) return
    const night = lastNightStart(maintenanceNow(), nightHour)
    for (const [name, agent] of agents) {
      if (consolidating.has(name)) continue
      const { lastAttempt } = yield* consolidationState(name)
      if (lastAttempt >= night) continue
      consolidating.add(name)
      yield* whenSlotIsSpare(runConsolidation(name, agent, night)).pipe(
        Effect.catchCause((cause) => Effect.logError('memory consolidation failed', cause)),
        Effect.ensuring(Effect.sync(() => void consolidating.delete(name))),
        Effect.forkIn(scope),
      )
    }
  })

  // 整理はチャットに何も出さないので、止めても知らせは出ない。
  const stopRunsOfAgent = (agent: string) =>
    Effect.forEach(
      [...maintenanceRuns.values()].filter((run) => run.agent === agent),
      (run) => Deferred.succeed(run.stop, 'stopped'),
      { discard: true },
    )

  // 落ちた整理のターンの Session は捨てるはずだったものなので、置き場所を消す。
  const discardSession = (sessionId: string) =>
    Effect.gen(function* () {
      const session = yield* getSession(sessionId)
      const agent = session && agents.get(session.conversation.agent)
      if (session && agent) yield* removeSessionDir(agent, session)
    })

  return { sweepConsolidation, stopRunsOfAgent, discardSession }
}
