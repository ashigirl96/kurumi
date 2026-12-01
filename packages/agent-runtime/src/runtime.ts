import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'

import { Context, Deferred, Duration, Effect, Layer, Option, Semaphore } from 'effect'
import { z } from 'zod'

import { accessWatch } from './access-watch.ts'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  type Policy,
  type ToolDecision,
} from './gate.ts'
import { makeKeyedLock } from './keyed-lock.ts'
import { backupMemory, copyBackupTo, mergeMemory } from './memory.ts'
import { type Deliver, type OutboundToDeliver, Undeliverable, makeOutbox } from './outbound.ts'
import { moveConversationDirs, sessionPaths } from './paths.ts'
import { recover } from './recovery.ts'
import type { Sandbox } from './sandbox.ts'
import {
  type ConversationId,
  type ConversationStyle,
  type ForkSpec,
  type MaintenanceReason,
  TurnId,
  conversationKinds,
} from './schema.ts'
import {
  type Access,
  AgentRuntimeDb,
  type ConversationRow,
  type ControlRequest,
  type DbError,
  type SessionRow,
  type StoreError,
  consumeHandoff,
  defaultStyle,
  ensureParent,
  ensureThread,
  findForkSpec,
  findLastTurnEnd,
  consolidationState,
  findLastCompletedTurn,
  findMaintenanceFork,
  insertConsolidation,
  listDigestsSince,
  findParent,
  findSession,
  findThread,
  getSession,
  insertSession,
  interruptDisallowedInbound,
  interruptUnassignedInbound,
  listMaintainable,
  listPendingControlRequests,
  maintenanceState,
  markControlHandled,
  listAccess,
  listSessionsAwaitingHandoff,
  listUnassignedInbound,
  replaceSession,
  storeInbound,
} from './store.ts'
import {
  type AgentConfig,
  type CredentialGatewayPort,
  type TurnControl,
  type TurnGrant,
  runMaintenanceTurn,
  runTurn,
} from './turn.ts'

export { Undeliverable }

export type {
  AgentConfig,
  ApprovalDecision,
  ApprovalRequest,
  CredentialGatewayPort,
  Deliver,
  OutboundToDeliver,
  Policy,
  ToolDecision,
  TurnGrant,
}

/** スレッドに加わる前の、そのスレッドの発言 */
export type EarlierMessage = Pick<
  InboundInput,
  'platformMessageId' | 'sender' | 'senderName' | 'fromUser' | 'mentioned' | 'body' | 'receivedAt'
>

export type InboundInput = {
  readonly channel: string
  /** チャットサービスの部屋の id。DM もチャンネルも 1 つの部屋である */
  readonly room: string
  /** スレッドへの返信のときだけ、スレッドの根の発言の ts。根の発言そのものや本流の発言には無い */
  readonly threadRoot?: string
  readonly agent: string
  readonly platformMessageId: string
  readonly sender: string
  readonly senderName: string
  readonly fromUser: boolean
  readonly conversationKind: ConversationKind
  readonly conversationName: string
  readonly mentioned: boolean
  readonly body: string
  readonly receivedAt: Date
  /**
   * スレッドの中でのメンションにだけ付く。このスレッドに初めて加わるときに 1 回だけ呼ばれ、
   * 加わる前のそのスレッドの発言を古い順に返す。この受信は含めない。
   */
  readonly earlierInThread?: Effect.Effect<readonly EarlierMessage[]>
}

export type ConversationKind = (typeof conversationKinds)[number]

/** 成功で返った時点で受信は DB にコミット済みなので、チャンネルはこれを待ってから ack する */
export type ReceiveOutcome = 'stored' | 'duplicate' | 'ignored' | 'not-allowed'

export type MaintenanceConfig = {
  /** 最後の発言からこの時間がたった会話の Digest を作る。既定は 30 分 */
  readonly idle?: Duration.Input
  /** 整理が要る会話を状態から探す間隔。既定は 1 分 */
  readonly interval?: Duration.Input
  /** 整理のターン 1 回の時間切れ。既定は 5 分 */
  readonly timeout?: Duration.Input
  /** 今の時刻（ms）。「最後の発言から 30 分後」を、時計を進めて確かめるために差し込める */
  readonly now?: () => number
  /** Memory を統合する夜の始まりの、ホストのローカル時間の時（0〜23）。毎日この時刻を過ぎた後の最初の整理で 1 回行う。指定しなければ Memory は統合しない */
  readonly nightHour?: number
}

export type RuntimeConfig = {
  readonly agents: Readonly<Record<string, AgentConfig>>
  readonly sandbox: Sandbox
  readonly channels: Readonly<Record<string, Deliver>>
  readonly onApprovalRequest: (request: ApprovalRequest) => Effect.Effect<void>
  readonly policy?: Policy
  readonly credentialGateway: CredentialGatewayPort
  /** 既定は 3 */
  readonly maxConcurrentTurns?: number
  /** 既定は 30 分 */
  readonly turnTimeout?: Duration.Input
  /** 既定は 15 分 */
  readonly approvalTimeout?: Duration.Input
  /** 配達関数を待つ時間。既定は 60 秒 */
  readonly deliveryTimeout?: Duration.Input
  /** 管理の CLI の停止・やり直しの要求を読む間隔。既定は 1 秒 */
  readonly requestInterval?: Duration.Input
  readonly maintenance?: MaintenanceConfig
}

export type RuntimeApi = {
  readonly receive: (message: InboundInput) => Effect.Effect<ReceiveOutcome, DbError>
  /** 知らない id と時間切れは false */
  readonly answerApproval: (id: string, decision: ApprovalDecision) => Effect.Effect<boolean>
}

const deliveryRetryDelay = '1 second'
const accessCheckInterval = '1 second'
const requestCheckInterval = '1 second'
const defaultTurnTimeout: Duration.Input = '30 minutes'
const defaultApprovalTimeout: Duration.Input = '15 minutes'
const defaultMaintenanceIdle: Duration.Input = '30 minutes'
const defaultMaintenanceInterval: Duration.Input = '1 minute'
const defaultMaintenanceTimeout: Duration.Input = '5 minutes'
const maintenanceSlotPoll = '50 millis'

const hasParentStep = (path: string) => path.split('/').includes('..')

const MemoryPath = z.string().refine((path) => {
  const normalized = posix.normalize(path)
  return (
    !hasParentStep(path) &&
    (normalized === '/work/memory' || normalized.startsWith('/work/memory/'))
  )
})

const RelativeGlob = z.string().refine((glob) => !glob.startsWith('/') && !hasParentStep(glob))

const other = z.unknown().optional()

// Memory の統合は、控えの写しの /work/memory だけを読み書きする。知らない欄は、確かめていないパスを道具に渡しうるので断る。パスの無い Glob と Grep は作業場所の全体を見るので、パスを必ず求める。
const memoryToolInputs: Readonly<Record<string, z.ZodType>> = {
  Read: z.strictObject({ file_path: MemoryPath, offset: other, limit: other, pages: other }),
  Write: z.strictObject({ file_path: MemoryPath, content: other }),
  Edit: z.strictObject({
    file_path: MemoryPath,
    old_string: other,
    new_string: other,
    replace_all: other,
  }),
  Glob: z.strictObject({ pattern: RelativeGlob, path: MemoryPath }),
  Grep: z.strictObject({
    pattern: other,
    path: MemoryPath,
    glob: RelativeGlob.optional(),
    type: other,
    output_mode: other,
    '-i': other,
    '-n': other,
    '-A': other,
    '-B': other,
    '-C': other,
    context: other,
    head_limit: other,
    offset: other,
    multiline: other,
  }),
}

const consolidationPolicy: Policy = ({ toolName, input }) =>
  Object.hasOwn(memoryToolInputs, toolName) && memoryToolInputs[toolName]!.safeParse(input).success
    ? 'allow'
    : 'deny'

/** `now` 以前で最も新しい、ローカル時間の `hour` 時 */
const lastNightStart = (now: number, hour: number) => {
  const start = new Date(now)
  start.setHours(hour, 0, 0, 0)
  if (start.getTime() > now) start.setDate(start.getDate() - 1)
  return start.getTime()
}

// 整理のターンは Digest を残す道具だけを持つので、ほかの道具は関所で断る。
const maintenancePolicy: Policy = ({ toolName }) =>
  toolName === 'mcp__kurumi__record_digest' ? 'allow' : 'deny'

/** 起こす（ターンを始めるか、走っているターンに押し込む）、残す（会話履歴に残すだけ）、捨てる（保存しない） */
export type Delivery = 'wake' | 'keep' | 'drop'

type Place = 'closed' | 'dm' | 'timeline' | 'threads-main' | 'threads-joined' | 'threads-unjoined'

type Situation = {
  readonly dm: boolean
  readonly style: ConversationStyle
  readonly thread: boolean
  readonly joined: boolean
  /** 親の会話の利用許可。未許可なら undefined */
  readonly access: Access | undefined
  readonly mentioned: boolean
  readonly allowed: boolean
}

const placeOf = (s: Situation): Place =>
  s.access === undefined
    ? 'closed'
    : s.dm
      ? 'dm'
      : s.style === 'timeline'
        ? 'timeline'
        : !s.thread
          ? 'threads-main'
          : s.joined
            ? 'threads-joined'
            : 'threads-unjoined'

/** 届け方の表。許された人のメンションの無い発言、許された人のメンションのある発言、許されない人の発言の順に決める */
const deliveries: Record<Place, { open: Delivery; mention: Delivery; outsider: Delivery }> = {
  closed: { open: 'drop', mention: 'drop', outsider: 'drop' },
  // DM は利用者だけの場で、ほかの人の発言は参考にも残さない。
  dm: { open: 'wake', mention: 'wake', outsider: 'drop' },
  timeline: { open: 'wake', mention: 'wake', outsider: 'keep' },
  'threads-main': { open: 'drop', mention: 'wake', outsider: 'drop' },
  'threads-joined': { open: 'wake', mention: 'wake', outsider: 'keep' },
  'threads-unjoined': { open: 'drop', mention: 'wake', outsider: 'drop' },
}

const admit = (s: Situation): Delivery => {
  const row = deliveries[placeOf(s)]
  return !s.allowed ? row.outsider : s.mentioned ? row.mention : row.open
}

const isAllowed = (access: Access | undefined, fromUser: boolean) =>
  access === 'everyone' || (access === 'user' && fromUser)

type SessionTarget = { readonly id: string; readonly conversationId: ConversationId }

// 子の CLI の会話の id は先に決め、fork が済んだかを、その id の会話記録の中身で判定できるようにする。
const newSessionRow = (conversationId: ConversationId, fork?: ForkSpec) =>
  ({
    id: crypto.randomUUID(),
    conversationId,
    status: 'active',
    ...(fork === undefined ? {} : { fork }),
    ...(fork !== undefined && 'atUuid' in fork ? { claudeSessionId: crypto.randomUUID() } : {}),
  }) as const

/** `threads` 型の本流でメンションされたら、その発言を根とするスレッドで答える */
const threadRootOf = (message: InboundInput, style: ConversationStyle) =>
  message.threadRoot ??
  (style === 'threads' && message.mentioned ? message.platformMessageId : undefined)

const toNewInbound = (message: InboundInput, conversationId: ConversationId) => ({
  conversationId,
  platformMessageId: message.platformMessageId,
  sender: message.sender,
  senderName: message.senderName,
  fromUser: message.fromUser,
  mentioned: message.mentioned,
  body: message.body,
  receivedAt: message.receivedAt,
})

const makeRuntime = (config: RuntimeConfig) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const scope = yield* Effect.scope
    const outbox = yield* makeOutbox(config.channels, deliveryRetryDelay, config.deliveryTimeout)

    const turnSlots = yield* Semaphore.make(config.maxConcurrentTurns ?? 3)
    const conversationLocks = new Map<ConversationId, Semaphore.Semaphore>()
    const lockOf = (key: ConversationId) => {
      const existing = conversationLocks.get(key)
      if (existing) return existing
      const created = Semaphore.makeUnsafe(1)
      conversationLocks.set(key, created)
      return created
    }

    const threadLock = makeKeyedLock()

    const approvals = new Map<string, Deferred.Deferred<ApprovalDecision>>()

    const turnDeps = {
      sandbox: config.sandbox,
      credentialGateway: config.credentialGateway,
      notifyOutbound: outbox.notify,
      turnTimeout: config.turnTimeout ?? defaultTurnTimeout,
      // 関所は、コンテナの中でコードを実行する攻撃者には境界にならないので、既定では全部を通す。
      policy: config.policy ?? (() => 'allow' as const),
      onApprovalRequest: config.onApprovalRequest,
      approvalTimeout: config.approvalTimeout ?? defaultApprovalTimeout,
      approvals,
    }

    // 利用許可は親の会話に持つので、実行中のターンは、親の会話の id（スレッドなら親の id）も持つ。
    const activeTurns = new Map<
      ConversationId,
      TurnControl & { readonly parentId: ConversationId; readonly agent: string }
    >()

    // 利用者のターンが枠を待っている間は、整理のターンに枠を渡さない。
    let waitingTurns = 0
    const takingSlot = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        waitingTurns++
        let waiting = true
        const arrived = Effect.sync(() => {
          if (waiting) {
            waiting = false
            waitingTurns--
          }
        })
        return turnSlots
          .withPermit(arrived.pipe(Effect.andThen(effect)))
          .pipe(Effect.ensuring(arrived))
      })

    // 利用者のターンと同じ上限を共有し、空いていて、待つ利用者のターンが無いときだけ始める。
    const whenSlotIsSpare = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        for (;;) {
          if (waitingTurns === 0) {
            const ran = yield* turnSlots.withPermitsIfAvailable(1)(effect)
            if (Option.isSome(ran)) return ran.value
          }
          yield* Effect.sleep(maintenanceSlotPoll)
        }
      })

    // やり直しの Digest を作る間、その会話の受信はターンに渡さず、やり直した後の Session が答える。
    const held = new Map<ConversationId, number>()
    const hold = (key: ConversationId) => void held.set(key, (held.get(key) ?? 0) + 1)
    const release = (key: ConversationId) => {
      const count = (held.get(key) ?? 1) - 1
      if (count <= 0) held.delete(key)
      else held.set(key, count)
    }

    const processSessionOnce = (target: SessionTarget) => {
      const key = target.conversationId
      return lockOf(key).withPermit(
        takingSlot(
          Effect.gen(function* () {
            const session = yield* getSession(target.id)
            if (session?.status === 'ended') {
              const current = yield* findSession(target.conversationId)
              return current?.status === 'active' ? current : undefined
            }
            if (session?.status !== 'active') return undefined
            const agent = config.agents[session.conversation.agent]
            if (!agent) {
              yield* Effect.logWarning(
                `no agent named ${session.conversation.agent}; its turns wait`,
              )
              return undefined
            }
            // 止める合図を読む前に置くので、読む間に届いた停止もこのターンに届く。
            const startTurn: Effect.Effect<void, StoreError, AgentRuntimeDb> = Effect.gen(
              function* () {
                if (held.has(session.conversationId)) return
                const control = {
                  stop: yield* Deferred.make<'stopped' | 'timeout'>(),
                  accept: undefined,
                  parentId: session.conversation.parentId ?? session.conversationId,
                  agent: session.conversation.agent,
                }
                activeTurns.set(key, control)
                const waiting = yield* listUnassignedInbound(session.conversationId)
                // 分岐した子の最初のターンは、利用者の受信を待たずに、Handoff だけで始める。
                if (
                  waiting.length === 0 &&
                  !(yield* listSessionsAwaitingHandoff).some((s) => s.id === session.id)
                )
                  return
                // 読む間に停止が届いたら、受信の取り消しと Handoff の消化が済んだ後の状態を、新しい合図で読み直す。
                if (yield* Deferred.isDone(control.stop)) {
                  yield* startTurn
                  return
                }
                if ((yield* getSession(session.id))?.status !== 'active') return
                yield* runTurn({ ...turnDeps, agent }, session, waiting, control)
                // 分岐したときは、作られた子の Session をここで起こす。
                for (const child of yield* listSessionsAwaitingHandoff) yield* kick(child)
                // CLI が会話を見つけられなかったターンは何も実行しておらず、受信は戻されている。次のターンは必ず組み直すので、1 回で終わる。
                if ((yield* findLastTurnEnd(session.id)) === 'resume_unreadable') yield* startTurn
              },
            )
            // 読んでから割り当てるまでに /stop が受信を取り消したら、新しい合図で読み直す。
            yield* startTurn.pipe(
              Effect.catchTag('InboundNotAssignable', () => startTurn),
              Effect.ensuring(Effect.sync(() => activeTurns.delete(key))),
            )
            return undefined
          }),
        ),
      )
    }

    const processSession = (target: SessionTarget) =>
      processSessionOnce(target).pipe(
        Effect.flatMap((replacement) =>
          replacement ? processSessionOnce(replacement) : Effect.succeed(undefined),
        ),
        Effect.asVoid,
      )

    const kick = (target: SessionTarget) =>
      processSession(target).pipe(
        Effect.catchCause((cause) => Effect.logError('turn failed', cause)),
        Effect.provideService(AgentRuntimeDb, db),
        Effect.forkIn(scope),
        Effect.asVoid,
      )

    const ensureSession = (conversation: ConversationRow) =>
      Effect.gen(function* () {
        const agent = config.agents[conversation.agent]
        if (!agent) return yield* Effect.die(new Error(`no agent named ${conversation.agent}`))
        let session: SessionRow | undefined = yield* findSession(conversation.id)
        if (!session) {
          yield* insertSession(newSessionRow(conversation.id, yield* findForkSpec(conversation)))
          session = yield* findSession(conversation.id)
        }
        const found = session!
        yield* Effect.promise(async () => {
          const dirs = sessionPaths(agent.dir, found)
          await mkdir(dirs.configDir, { recursive: true })
          await mkdir(dirs.workspaceDir, { recursive: true })
          await mkdir(dirs.homeDir, { recursive: true })
        })
        return found
      })

    const maintenanceRuns = new Map<
      string,
      { readonly stop: Deferred.Deferred<'stopped' | 'timeout'>; readonly agent: string }
    >()
    const maintaining = new Map<ConversationId, Deferred.Deferred<void>>()
    const maintenanceNow = config.maintenance?.now ?? Date.now
    const maintenanceIdleMs = Duration.toMillis(config.maintenance?.idle ?? defaultMaintenanceIdle)

    // 会話の Session を fork した、終えた Session の行で整理のターンを走らせ、ターンの後で fork を捨てる。
    const runMaintenance = (
      conversation: ConversationRow,
      agent: AgentConfig,
      reason: MaintenanceReason,
    ) =>
      Effect.gen(function* () {
        const active = yield* findSession(conversation.id)
        const fork = active ? yield* findMaintenanceFork(active) : undefined
        const row = { ...newSessionRow(conversation.id, fork), status: 'ended' } as const
        yield* insertSession(row)
        const session = (yield* getSession(row.id))!
        const dirs = sessionPaths(agent.dir, session)
        const control: TurnControl = {
          stop: yield* Deferred.make<'stopped' | 'timeout'>(),
          accept: undefined,
        }
        maintenanceRuns.set(session.id, { stop: control.stop, agent: conversation.agent })
        yield* Effect.promise(async () => {
          await mkdir(dirs.configDir, { recursive: true })
          await mkdir(dirs.workspaceDir, { recursive: true })
          await mkdir(dirs.homeDir, { recursive: true })
        })
        const turn = runMaintenanceTurn(
          {
            ...turnDeps,
            agent,
            policy: maintenancePolicy,
            turnTimeout: config.maintenance?.timeout ?? defaultMaintenanceTimeout,
          },
          session,
          reason,
          control,
        )
        yield* Effect.gen(function* () {
          yield* turn
          // CLI が fork を受け付けなかったときは、同じ Session で、会話記録の無いまま History から読んで作り直す。
          if ((yield* findLastTurnEnd(session.id)) === 'resume_unreadable') yield* turn
        }).pipe(
          Effect.ensuring(
            Effect.promise(async () => {
              maintenanceRuns.delete(session.id)
              await rm(dirname(dirs.configDir), { recursive: true, force: true })
            }),
          ),
        )
      })

    // 同じ会話の整理は 1 つだけ走らせ、重なった呼び出しには走っているものの終わりを返す。整理は失敗しても何も起こさない。
    const startMaintenance = (conversation: ConversationRow, reason: MaintenanceReason) =>
      Effect.gen(function* () {
        const running = maintaining.get(conversation.id)
        if (running) return running
        const agent = config.agents[conversation.agent]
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

    const sweepMaintenance = Effect.gen(function* () {
      yield* sweepConsolidation
      for (const conversation of yield* listMaintainable) {
        if (maintaining.has(conversation.id) || activeTurns.has(conversation.id)) continue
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

    const consolidating = new Set<string>()

    // 控えを基点に、控えの写しの上で整理のターンに Memory を変えさせ、終えたら今の Memory と 3 方向で合わせる。
    const runConsolidation = (agentName: string, agent: AgentConfig) =>
      Effect.gen(function* () {
        const { lastMerged } = yield* consolidationState(agentName)
        const sources = yield* listDigestsSince(agentName, lastMerged)
        const carrier = sources.at(-1)?.conversation
        if (!carrier) return
        const startedAt = new Date(maintenanceNow())
        const backup = yield* Effect.promise(() => backupMemory(agent.dir, startedAt.getTime()))
        const scratch = join(agent.dir, 'memory-merge')
        const workspaceDir = join(scratch, 'work')
        yield* Effect.promise(async () => {
          await rm(scratch, { recursive: true, force: true })
          await copyBackupTo(agent.dir, backup, workspaceDir)
        })
        const row = { ...newSessionRow(carrier.id), status: 'ended' } as const
        yield* insertSession(row)
        const session = (yield* getSession(row.id))!
        const dirs = sessionPaths(agent.dir, session)
        const control: TurnControl = {
          stop: yield* Deferred.make<'stopped' | 'timeout'>(),
          accept: undefined,
        }
        maintenanceRuns.set(session.id, { stop: control.stop, agent: agentName })
        yield* Effect.promise(async () => {
          await mkdir(dirs.configDir, { recursive: true })
          await mkdir(dirs.homeDir, { recursive: true })
        })
        yield* runMaintenanceTurn(
          {
            ...turnDeps,
            agent,
            policy: consolidationPolicy,
            turnTimeout: config.maintenance?.timeout ?? defaultMaintenanceTimeout,
          },
          session,
          'memory',
          control,
          {
            workspaceDir,
            digests: sources.map(({ digest, conversation }) => ({
              conversation: conversation.name ?? conversation.room,
              headline: digest.headline,
              body: digest.body,
              at: digest.createdAt,
            })),
          },
        ).pipe(Effect.ensuring(Effect.sync(() => void maintenanceRuns.delete(session.id))))
        const completed =
          (yield* findLastCompletedTurn(session.id, TurnId(Number.MAX_SAFE_INTEGER))) !== undefined
        // 合わせが壊れたときは、通常のターンが書いた Memory を触らない側に倒す。
        const merged = completed
          ? yield* Effect.promise(() => mergeMemory(agent.dir, backup, workspaceDir)).pipe(
              Effect.catchCause(() => Effect.succeed(undefined)),
            )
          : undefined
        yield* Effect.promise(async () => {
          await rm(scratch, { recursive: true, force: true })
          await rm(dirname(dirs.configDir), { recursive: true, force: true })
        })
        yield* insertConsolidation({
          agent: agentName,
          backup,
          outcome:
            merged === undefined
              ? 'failed'
              : merged.conflicts.length === 0
                ? 'merged'
                : 'conflicted',
          conflicts: JSON.stringify(merged?.conflicts ?? []),
          startedAt,
          endedAt: new Date(maintenanceNow()),
        })
      })

    // 夜の始まりより前に整理した Agent だけが対象で、止まっていた間に夜が過ぎても、次に起きたときに行う。
    const sweepConsolidation = Effect.gen(function* () {
      const nightHour = config.maintenance?.nightHour
      if (nightHour === undefined) return
      const night = lastNightStart(maintenanceNow(), nightHour)
      for (const [name, agent] of Object.entries(config.agents)) {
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

    const stopTurnOf = (key: ConversationId) => {
      const control = activeTurns.get(key)
      return control ? Deferred.succeed(control.stop, 'stopped') : Effect.void
    }
    const stopTurnsUnder = (parentId: ConversationId) =>
      Effect.forEach(
        [...activeTurns].filter(([, control]) => control.parentId === parentId),
        ([key]) => stopTurnOf(key),
        { discard: true },
      )

    // 整理のターンも止める。整理はチャットに何も出さないので、止めても知らせは出ない。
    const stopTurnsOfAgent = (agent: string) =>
      Effect.forEach(
        [...activeTurns].filter(([, control]) => control.agent === agent),
        ([key]) => stopTurnOf(key),
        { discard: true },
      ).pipe(
        Effect.andThen(
          Effect.forEach(
            [...maintenanceRuns.values()].filter((run) => run.agent === agent),
            (run) => Deferred.succeed(run.stop, 'stopped'),
            { discard: true },
          ),
        ),
      )

    const watch = accessWatch<ConversationId>()
    const enforceAccess = Effect.gen(function* () {
      const settle = watch.begin()
      const rows = yield* listAccess
      // 止めたターンの後に、許されない待ちの受信が回らないよう、止めるより先に取り消す。
      yield* interruptDisallowedInbound
      for (const key of settle(new Map(rows.map((row) => [row.id, row.access!]))))
        yield* stopTurnsUnder(key)
    })

    // 要求の行が指す Session を終えるので、同じ要求を 2 度処理しても、終わった Session には何も起きない。
    const resetSession = (sessionId: string) =>
      Effect.gen(function* () {
        const current = yield* getSession(sessionId)
        if (current?.status !== 'active') return
        const { conversation } = current
        // 動いているターンを止めてから、その会話の Digest を作り、作り終えてから Session を終える。
        yield* stopTurnOf(conversation.id)
        yield* digestBeforeReset(conversation)
        yield* replaceSession(current.id, newSessionRow(conversation.id))
        yield* kick(yield* ensureSession(conversation))
      })

    // 止めたターンの後に、待ちの受信が回らないよう、止めるより先に受信を取り消す。
    const handleRequest = (request: ControlRequest) =>
      Effect.gen(function* () {
        if (request.kind === 'reset') yield* resetSession(request.sessionId!)
        else if (request.conversationId === null) {
          yield* interruptUnassignedInbound({ agent: request.agent })
          yield* consumeHandoff({ agent: request.agent })
          yield* stopTurnsOfAgent(request.agent)
        } else {
          yield* interruptUnassignedInbound({ conversationId: request.conversationId })
          yield* consumeHandoff({ conversationId: request.conversationId })
          yield* stopTurnOf(request.conversationId)
        }
      })

    // やり直しは Digest を作る間待つので、別のファイバーで進め、Agent の停止などを待たせない。
    const resetting = new Set<number>()
    const handleRequests = (withResets: boolean) =>
      Effect.gen(function* () {
        for (const request of yield* listPendingControlRequests) {
          if (request.kind !== 'reset') {
            yield* handleRequest(request)
            yield* markControlHandled(request.id)
          } else if (withResets && !resetting.has(request.id)) {
            resetting.add(request.id)
            hold(request.conversationId!)
            yield* handleRequest(request).pipe(
              Effect.andThen(markControlHandled(request.id)),
              Effect.catchCause((cause) => Effect.logError('reset failed', cause)),
              Effect.ensuring(
                Effect.sync(() => {
                  resetting.delete(request.id)
                  release(request.conversationId!)
                }),
              ),
              Effect.forkIn(scope),
            )
          }
        }
      })

    const receiveOnce = (message: InboundInput) =>
      Effect.gen(function* () {
        // 利用許可と型は受信のたびに DB から読むので、CLI での変更が再起動なしで次の受信から効く。
        const known = yield* findParent(message)
        const dm = message.conversationKind === 'dm'
        const access = dm ? 'user' : (known?.access ?? undefined)
        const style = known?.style ?? defaultStyle(message.conversationKind)
        const existingThread =
          message.threadRoot === undefined
            ? undefined
            : yield* findThread(message, message.threadRoot)
        const decision = admit({
          dm,
          style,
          thread: message.threadRoot !== undefined,
          joined: existingThread?.joined === true,
          access,
          mentioned: message.mentioned,
          allowed: isAllowed(access, message.fromUser),
        })
        if (decision === 'drop')
          return access === undefined && message.fromUser && message.mentioned
            ? ('not-allowed' as const)
            : ('ignored' as const)
        // 次の読みまでに行が足されて消えても、この受信のターンを下げた利用許可で止められるようにする。
        if (known?.access) watch.admit(known.id, known.access)
        if (message.channel === '' || message.room === '' || message.agent === '')
          yield* Effect.die(new Error('empty agent conversation'))
        const parent = yield* ensureParent({
          channel: message.channel,
          agent: message.agent,
          room: message.room,
          kind: message.conversationKind,
          name: message.conversationName,
        })
        const root = threadRootOf(message, style)
        // 加わる前の発言は、threads 型のスレッドに初めて加わるときだけ読む。DM と timeline 型は、本流を会話履歴に残している前提で読まないので、型や利用許可を後から変えた部屋では、スレッドの根が履歴に無いことがある。
        const earlier =
          message.threadRoot !== undefined && existingThread === undefined && style === 'threads'
            ? yield* message.earlierInThread ?? Effect.succeed([])
            : []
        const conversation =
          root === undefined
            ? parent
            : yield* ensureThread(
                parent,
                root,
                message.mentioned && style === 'threads' ? 'mention' : 'user',
                earlier,
              )
        if (decision === 'keep') {
          const kept = yield* storeInbound({
            ...toNewInbound(message, conversation.id),
            wakes: false,
          })
          return kept ? ('stored' as const) : ('duplicate' as const)
        }
        const session = yield* ensureSession(conversation)
        const stored = yield* storeInbound(toNewInbound(message, conversation.id))
        const pushed = stored
          ? yield* (
              activeTurns.get(session.conversationId)?.accept?.(stored) ?? Effect.succeed(false)
            ).pipe(
              Effect.catchCause((cause) => Effect.as(Effect.logError('push failed', cause), false)),
            )
          : false
        if (!pushed) yield* kick(session)
        return stored ? ('stored' as const) : ('duplicate' as const)
      }).pipe(Effect.provideService(AgentRuntimeDb, db))

    // 加わっていないスレッドで、行を書く前に着いたメンションの無い発言は捨てられるので、同じスレッドの受信は 1 本ずつ流す。
    const receive = (message: InboundInput) =>
      message.threadRoot === undefined
        ? receiveOnce(message)
        : threadLock.withLock(
            JSON.stringify([message.channel, message.agent, message.room, message.threadRoot]),
            receiveOnce(message),
          )

    const answerApproval = (id: string, decision: ApprovalDecision) => {
      const answer = approvals.get(id)
      return answer ? Deferred.succeed(answer, decision) : Effect.succeed(false)
    }

    // 起動のたびに移すので、Release の更新でも開発の起動でも、最初のターンより前に移り終える。
    for (const agent of Object.values(config.agents))
      yield* Effect.promise(() => moveConversationDirs(agent.dir))
    const checkRequests = (withResets: boolean) =>
      handleRequests(withResets).pipe(
        Effect.catchCause((cause) => Effect.logError('control request failed', cause)),
        Effect.provideService(AgentRuntimeDb, db),
      )
    const checkMaintenance = sweepMaintenance.pipe(
      Effect.catchCause((cause) => Effect.logError('maintenance sweep failed', cause)),
      Effect.provideService(AgentRuntimeDb, db),
    )
    const checkAccess = enforceAccess.pipe(
      Effect.catchCause((cause) => Effect.logError('access check failed', cause)),
      Effect.provideService(AgentRuntimeDb, db),
    )
    // 止まっている間に下げた利用許可も、復旧で待ちの受信を回す前に効かせる。
    yield* checkAccess
    // やり直しは、復旧が未完了のターンを閉じた後に始める。整理のターンを閉じてしまわないため。
    yield* checkRequests(false)
    const wakeSessions = yield* recover(config.sandbox).pipe(
      Effect.provideService(AgentRuntimeDb, db),
      Effect.orDie,
    )
    yield* outbox.run.pipe(Effect.provideService(AgentRuntimeDb, db), Effect.forkIn(scope))
    yield* checkAccess.pipe(Effect.delay(accessCheckInterval), Effect.forever, Effect.forkIn(scope))
    yield* checkRequests(true)
    yield* checkRequests(true).pipe(
      Effect.delay(config.requestInterval ?? requestCheckInterval),
      Effect.forever,
      Effect.forkIn(scope),
    )
    // 止まっていた間に、整理が要る時間になった会話も、同じ判定で拾う。
    yield* checkMaintenance
    yield* checkMaintenance.pipe(
      Effect.delay(config.maintenance?.interval ?? defaultMaintenanceInterval),
      Effect.forever,
      Effect.forkIn(scope),
    )
    for (const session of wakeSessions) yield* kick(session)

    return { receive, answerApproval } satisfies RuntimeApi
  })

export class Runtime extends Context.Service<Runtime, RuntimeApi>()(
  '@kurumi/agent-runtime/Runtime',
) {
  static readonly layer = (config: RuntimeConfig): Layer.Layer<Runtime, never, AgentRuntimeDb> =>
    Layer.effect(Runtime, makeRuntime(config))
}
