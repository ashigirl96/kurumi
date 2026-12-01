import { mkdir } from 'node:fs/promises'

import { Context, Deferred, type Duration, Effect, Layer, Semaphore } from 'effect'

import { accessWatch } from './access-watch.ts'
import {
  type ApprovalDecision,
  type ApprovalRequest,
  type Policy,
  type ToolDecision,
} from './gate.ts'
import { makeKeyedLock } from './keyed-lock.ts'
import { type Deliver, type OutboundToDeliver, Undeliverable, makeOutbox } from './outbound.ts'
import { moveConversationDirs, sessionPaths } from './paths.ts'
import { recover } from './recovery.ts'
import type { Sandbox } from './sandbox.ts'
import {
  type ConversationId,
  type ConversationStyle,
  type ForkSpec,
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
  defaultStyle,
  ensureParent,
  ensureThread,
  findForkSpec,
  findLastTurnEnd,
  findParent,
  findSession,
  findThread,
  getSession,
  insertSession,
  interruptDisallowedInbound,
  interruptUnassignedInbound,
  listPendingControlRequests,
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
    ...(fork === undefined ? {} : { fork, claudeSessionId: crypto.randomUUID() }),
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

    const processSessionOnce = (target: SessionTarget) => {
      const key = target.conversationId
      return lockOf(key).withPermit(
        turnSlots.withPermit(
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
            // 読んだ後に止める合図を置くので、読む前の /stop は受信の取り消しだけで、このターンを止めない。
            const startTurn: Effect.Effect<void, StoreError, AgentRuntimeDb> = Effect.gen(
              function* () {
                const waiting = yield* listUnassignedInbound(session.conversationId)
                // 分岐した子の最初のターンは、利用者の受信を待たずに、Handoff だけで始める。
                if (
                  waiting.length === 0 &&
                  !(yield* listSessionsAwaitingHandoff).some((s) => s.id === session.id)
                )
                  return
                const control = {
                  stop: yield* Deferred.make<'stopped' | 'timeout'>(),
                  accept: undefined,
                  parentId: session.conversation.parentId ?? session.conversationId,
                  agent: session.conversation.agent,
                }
                activeTurns.set(key, control)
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

    const stopTurnsOfAgent = (agent: string) =>
      Effect.forEach(
        [...activeTurns].filter(([, control]) => control.agent === agent),
        ([key]) => stopTurnOf(key),
        { discard: true },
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
        yield* replaceSession(current.id, newSessionRow(conversation.id))
        yield* stopTurnOf(conversation.id)
        yield* kick(yield* ensureSession(conversation))
      })

    // 止めたターンの後に、待ちの受信が回らないよう、止めるより先に受信を取り消す。
    const handleRequest = (request: ControlRequest) =>
      Effect.gen(function* () {
        if (request.kind === 'reset') yield* resetSession(request.sessionId!)
        else if (request.conversationId === null) {
          yield* interruptUnassignedInbound({ agent: request.agent })
          yield* stopTurnsOfAgent(request.agent)
        } else {
          yield* interruptUnassignedInbound({ conversationId: request.conversationId })
          yield* stopTurnOf(request.conversationId)
        }
      })

    const handleRequests = Effect.gen(function* () {
      for (const request of yield* listPendingControlRequests) {
        yield* handleRequest(request)
        yield* markControlHandled(request.id)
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
    const checkRequests = handleRequests.pipe(
      Effect.catchCause((cause) => Effect.logError('control request failed', cause)),
      Effect.provideService(AgentRuntimeDb, db),
    )
    const checkAccess = enforceAccess.pipe(
      Effect.catchCause((cause) => Effect.logError('access check failed', cause)),
      Effect.provideService(AgentRuntimeDb, db),
    )
    // 止まっている間に下げた利用許可も、復旧で待ちの受信を回す前に効かせる。
    yield* checkAccess
    yield* checkRequests
    const wakeSessions = yield* recover(config.sandbox).pipe(
      Effect.provideService(AgentRuntimeDb, db),
      Effect.orDie,
    )
    yield* outbox.run.pipe(Effect.provideService(AgentRuntimeDb, db), Effect.forkIn(scope))
    yield* checkAccess.pipe(Effect.delay(accessCheckInterval), Effect.forever, Effect.forkIn(scope))
    yield* checkRequests.pipe(
      Effect.delay(config.requestInterval ?? requestCheckInterval),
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
