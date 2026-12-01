import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { Deferred, Duration, Effect, type Scope } from 'effect'

import { type Policy, consolidationPolicy, maintenancePolicy } from './gate.ts'
import {
  consolidationState,
  findMaintenanceFork,
  insertConsolidation,
  historySince,
  listMaintainable,
  maintenanceState,
} from './maintenance-store.ts'
import { backupMemory, copyBackupTo, mergeMemory } from './memory.ts'
import type { ConversationId, ForkSpec, MaintenanceReason } from './schema.ts'
import { makeSessionDirs, newSessionRow, removeSessionDir } from './session-setup.ts'
import {
  type ConversationRow,
  type SessionRow,
  findLastCompletedTurn,
  findLastTurnEnd,
  findSession,
  getSession,
  insertSession,
  optionalThreadRoot,
} from './store.ts'
import { type AgentConfig, type TurnControl, type TurnDeps, runMaintenanceTurn } from './turn.ts'

export type MaintenanceConfig = {
  /** 最後の発言からこの時間がたった会話の Digest を作る */
  readonly idle?: Duration.Input
  /** 整理が要る会話を状態から探す間隔 */
  readonly interval?: Duration.Input
  readonly timeout?: Duration.Input
  /** 今の時刻（ms）。「最後の発言から 30 分後」を、時計を進めて確かめるために差し込める */
  readonly now?: () => number
  /** Memory を統合する夜の始まりの、ホストのローカル時間の時（0〜23）。毎日この時刻を過ぎた後の最初の整理で 1 回行う。指定しなければ Memory は統合しない */
  readonly nightHour?: number
  /** 1 回の Memory の統合に渡す発言の上限。超えた分は次の統合で読む */
  readonly consolidationLimit?: number
}

const defaultMaintenanceIdle: Duration.Input = '30 minutes'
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
  readonly agents: Readonly<Record<string, AgentConfig>>
  readonly config: MaintenanceConfig | undefined
  readonly scope: Scope.Scope
  readonly turnDeps: Omit<TurnDeps, 'agent'>
  readonly whenSlotIsSpare: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly hasActiveTurn: (conversationId: ConversationId) => boolean
}) => {
  const { agents, config, scope, turnDeps, whenSlotIsSpare } = deps
  const maintenanceRuns = new Map<
    string,
    { readonly stop: Deferred.Deferred<'stopped' | 'timeout'>; readonly agent: string }
  >()
  const maintaining = new Map<ConversationId, Deferred.Deferred<void>>()
  const maintenanceNow = config?.now ?? Date.now
  const maintenanceIdleMs = Duration.toMillis(config?.idle ?? defaultMaintenanceIdle)

  const maintenanceDeps = (agent: AgentConfig, policy: Policy) => ({
    ...turnDeps,
    agent,
    policy,
    turnTimeout: config?.timeout ?? defaultMaintenanceTimeout,
  })

  // 整理の Session は終えた行で作るので、会話の今の Session と取り違えない。置き場所はターンの後で捨てる。
  const withMaintenanceSession = <A, E, R>(
    agentName: string,
    agent: AgentConfig,
    conversationId: ConversationId,
    fork: ForkSpec | undefined,
    use: (session: SessionRow, control: TurnControl) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const created = { ...newSessionRow(conversationId, fork), status: 'ended' } as const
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

  const runMaintenance = (
    conversation: ConversationRow,
    agent: AgentConfig,
    reason: MaintenanceReason,
  ) =>
    Effect.gen(function* () {
      const active = yield* findSession(conversation.id)
      const fork = active ? yield* findMaintenanceFork(active) : undefined
      yield* withMaintenanceSession(
        conversation.agent,
        agent,
        conversation.id,
        fork,
        (session, control) =>
          Effect.gen(function* () {
            const turn = runMaintenanceTurn(
              maintenanceDeps(agent, maintenancePolicy),
              session,
              reason,
              control,
            )
            yield* turn
            // CLI が fork を受け付けなかったときは、同じ Session で、会話記録の無いまま History から読んで作り直す。
            if ((yield* findLastTurnEnd(session.id)) === 'resume_unreadable') yield* turn
          }),
      )
    })

  // 同じ会話の整理は 1 つだけ走らせ、重なった呼び出しには走っているものの終わりを返す。整理は失敗しても何も起こさない。
  const startMaintenance = (conversation: ConversationRow, reason: MaintenanceReason) =>
    Effect.gen(function* () {
      const running = maintaining.get(conversation.id)
      if (running) return running
      const agent = agents[conversation.agent]
      if (!agent) return undefined
      const done = yield* Deferred.make<void>()
      maintaining.set(conversation.id, done)
      yield* whenSlotIsSpare(runMaintenance(conversation, agent, reason)).pipe(
        Effect.catchCause((cause) => Effect.logError('maintenance failed', cause)),
        Effect.ensuring(
          Effect.suspend(() => {
            maintaining.delete(conversation.id)
            return Deferred.succeed(done, undefined)
          }),
        ),
        Effect.forkIn(scope),
      )
      return done
    })

  // 整理が要るのは、最後の整理より後に発言か圧縮があった会話。圧縮は走っているターンが終わってから、発言は止んで十分たってから。
  const maintenanceDue = (conversation: ConversationRow) =>
    Effect.gen(function* () {
      const { lastActivity, lastAttempt } = yield* maintenanceState(conversation)
      const compactedAt = conversation.compactedAt?.getTime() ?? 0
      if (compactedAt > lastAttempt) return 'compaction' as const
      return lastActivity > lastAttempt && maintenanceNow() - lastActivity >= maintenanceIdleMs
        ? ('idle' as const)
        : undefined
    })

  const consolidating = new Set<string>()

  const runConsolidation = (agentName: string, agent: AgentConfig) =>
    Effect.gen(function* () {
      const { from } = yield* consolidationState(agentName)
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
        undefined,
        (session, control) =>
          runMaintenanceTurn(
            maintenanceDeps(agent, consolidationPolicy),
            session,
            'memory',
            control,
            {
              workspaceDir,
              sources: sources.map(({ conversation, messages }) => ({
                conversation: conversation.name ?? conversation.room,
                thread: optionalThreadRoot(conversation.threadRoot),
                messages,
              })),
            },
          ).pipe(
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
    for (const [name, agent] of Object.entries(agents)) {
      if (consolidating.has(name)) continue
      const { lastAttempt } = yield* consolidationState(name)
      if (lastAttempt >= night) continue
      consolidating.add(name)
      yield* whenSlotIsSpare(runConsolidation(name, agent)).pipe(
        Effect.catchCause((cause) => Effect.logError('memory consolidation failed', cause)),
        Effect.ensuring(Effect.sync(() => void consolidating.delete(name))),
        Effect.forkIn(scope),
      )
    }
  })

  const sweep = Effect.gen(function* () {
    yield* sweepConsolidation
    for (const conversation of yield* listMaintainable) {
      if (maintaining.has(conversation.id) || deps.hasActiveTurn(conversation.id)) continue
      const reason = yield* maintenanceDue(conversation)
      if (reason) yield* startMaintenance(conversation, reason)
    }
  })

  const digestBeforeReset = (conversation: ConversationRow) =>
    Effect.gen(function* () {
      const { lastActivity, lastAttempt } = yield* maintenanceState(conversation)
      const maintainable = (yield* listMaintainable).some((c) => c.id === conversation.id)
      if (!maintainable || lastActivity <= lastAttempt) return
      const done = yield* startMaintenance(conversation, 'reset')
      if (done) yield* Deferred.await(done)
    })

  // 整理はチャットに何も出さないので、止めても知らせは出ない。
  const stopRunsOfAgent = (agent: string) =>
    Effect.forEach(
      [...maintenanceRuns.values()].filter((run) => run.agent === agent),
      (run) => Deferred.succeed(run.stop, 'stopped'),
      { discard: true },
    )

  // 落ちた整理のターンの Session は捨てるはずだった fork なので、置き場所を消す。
  const discardSession = (sessionId: string) =>
    Effect.gen(function* () {
      const session = yield* getSession(sessionId)
      const agent = session && agents[session.conversation.agent]
      if (session && agent) yield* removeSessionDir(agent, session)
    })

  return { sweep, digestBeforeReset, stopRunsOfAgent, discardSession }
}
