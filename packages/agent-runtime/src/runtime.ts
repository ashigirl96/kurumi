import { mkdir } from 'node:fs/promises'

import { Context, Deferred, type Duration, Effect, Layer, Semaphore } from 'effect'

import {
  type ApprovalDecision,
  type ApprovalRequest,
  type Policy,
  type ToolDecision,
} from './gate.ts'
import { type Deliver, type OutboundToDeliver, Undeliverable, makeOutbox } from './outbound.ts'
import { moveConversationDirs, sessionPaths } from './paths.ts'
import { recover } from './recovery.ts'
import type { Sandbox } from './sandbox.ts'
import { conversationKinds } from './schema.ts'
import {
  type Access,
  AgentRuntimeDb,
  type ConversationKey,
  type SessionRow,
  type DbError,
  findSession,
  getAccess,
  getSession,
  insertOutbound,
  insertSession,
  interruptDisallowedInbound,
  interruptUnassignedInbound,
  listAccess,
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

export type InboundInput = {
  readonly channel: string
  readonly conversation: string
  /** 受け取った Agent。受信はこの Agent の Session のターンにだけ渡る */
  readonly agent: string
  readonly platformMessageId: string
  readonly sender: string
  readonly senderName: string
  /** 送り手が Instance の利用者か */
  readonly fromUser: boolean
  readonly conversationKind: ConversationKind
  readonly conversationName: string
  /** 本文がこの Agent の bot へのメンションを含むか。チャンネルではメンションの無い受信で動かない */
  readonly mentioned: boolean
  readonly body: string
  readonly receivedAt: Date
}

export type ConversationKind = (typeof conversationKinds)[number]

/**
 * `receive` が成功で返った時点で、受信は DB にコミット済み。チャンネルはこれを待ってから ack する。
 * `ignored` と `not-allowed` は保存していない。`not-allowed` は未許可の会話での利用者のメンションで、設定の仕方を本人に返す。
 */
export type ReceiveOutcome =
  | 'stored'
  | 'duplicate'
  | 'stop'
  | 'new-session'
  | 'ignored'
  | 'not-allowed'

export type RuntimeConfig = {
  /** 受信の `agent` で引く。載っていない Agent の受信は受け取らず、その Session のターンも動かさない */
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
}

export type RuntimeApi = {
  readonly receive: (message: InboundInput) => Effect.Effect<ReceiveOutcome, DbError>
  /** 知らない id と時間切れは false */
  readonly answerApproval: (id: string, decision: ApprovalDecision) => Effect.Effect<boolean>
}

const deliveryRetryDelay = '1 second'
const accessCheckInterval = '1 second'
const defaultTurnTimeout: Duration.Input = '30 minutes'
const defaultApprovalTimeout: Duration.Input = '15 minutes'
const lostPendingNotice =
  '会話の記録を読めないため、今は答えられません。/new で新しいセッションを始めると、待っているメッセージに答えます（それまでの会話の文脈は引き継がれません）。'

type Admission = 'run' | 'command' | 'ignored' | 'not-allowed'

// DM の利用許可は表に載せず、いつも利用者のみ。コマンドは利用許可によらず利用者だけが使える。
const admission = (message: InboundInput, access: Access | undefined): Admission => {
  if (message.conversationKind === 'channel' && !message.mentioned) return 'ignored'
  const command = message.body.trim()
  if (command === '/stop' || command === '/new') return message.fromUser ? 'command' : 'ignored'
  const level = message.conversationKind === 'dm' ? 'user' : access
  if (level === 'everyone' || (level === 'user' && message.fromUser)) return 'run'
  return level === undefined && message.fromUser ? 'not-allowed' : 'ignored'
}

const accessRank = (level: Access | undefined) =>
  level === undefined ? 0 : level === 'user' ? 1 : 2

const keyOf = (target: ConversationKey) =>
  JSON.stringify([target.channel, target.conversation, target.agent])

type SessionTarget = ConversationKey & { readonly id: string }

const newSessionRow = ({ channel, conversation, agent }: ConversationKey) =>
  Effect.gen(function* () {
    if (channel === '' || conversation === '' || agent === '')
      yield* Effect.die(new Error('empty conversation key'))
    return { id: crypto.randomUUID(), channel, conversation, agent, status: 'active' } as const
  })

const makeRuntime = (config: RuntimeConfig) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const scope = yield* Effect.scope
    const outbox = yield* makeOutbox(config.channels, deliveryRetryDelay, config.deliveryTimeout)

    const turnSlots = yield* Semaphore.make(config.maxConcurrentTurns ?? 3)
    const conversationLocks = new Map<string, Semaphore.Semaphore>()
    const lockOf = (key: string) => {
      const existing = conversationLocks.get(key)
      if (existing) return existing
      const created = Semaphore.makeUnsafe(1)
      conversationLocks.set(key, created)
      return created
    }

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

    const activeTurns = new Map<string, TurnControl>()

    const processSessionOnce = (target: SessionTarget) => {
      const key = keyOf(target)
      return lockOf(key).withPermit(
        turnSlots.withPermit(
          Effect.gen(function* () {
            const session = yield* getSession(target.id)
            if (session?.status === 'ended') {
              const current = yield* findSession(target)
              return current?.status === 'active' ? current : undefined
            }
            if (session?.status !== 'active') return undefined
            const agent = config.agents[session.agent]
            if (!agent) {
              yield* Effect.logWarning(`no agent named ${session.agent}; its turns wait`)
              return undefined
            }
            // 読んだ後に止める合図を置くので、読む前の /stop は受信の取り消しだけで、このターンを止めない。
            const startTurn = Effect.gen(function* () {
              const [first, ...rest] = yield* listUnassignedInbound(session)
              if (!first) return
              const control: TurnControl = {
                stop: yield* Deferred.make<'stopped' | 'timeout'>(),
                accept: undefined,
              }
              activeTurns.set(key, control)
              if ((yield* getSession(session.id))?.status !== 'active') return
              yield* runTurn({ ...turnDeps, agent }, session, [first, ...rest], control)
            })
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

    // /new の差し替えと競って終了済みの Session を受けたら、今の Session へ引き直す。
    const processSession = (target: SessionTarget) =>
      processSessionOnce(target).pipe(
        Effect.flatMap((next) => (next ? processSessionOnce(next) : Effect.succeed(undefined))),
        Effect.asVoid,
      )

    const kick = (target: SessionTarget) =>
      processSession(target).pipe(
        Effect.catchCause((cause) => Effect.logError('turn failed', cause)),
        Effect.provideService(AgentRuntimeDb, db),
        Effect.forkIn(scope),
        Effect.asVoid,
      )

    const ensureSession = (key: ConversationKey) =>
      Effect.gen(function* () {
        const agent = config.agents[key.agent]
        if (!agent) return yield* Effect.die(new Error(`no agent named ${key.agent}`))
        let session: SessionRow | undefined = yield* findSession(key)
        if (!session) {
          yield* insertSession(yield* newSessionRow(key))
          session = yield* findSession(key)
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

    const stopTurnOf = (key: string) => {
      const control = activeTurns.get(key)
      return control ? Deferred.succeed(control.stop, 'stopped') : Effect.void
    }
    const stopActiveTurn = (target: ConversationKey) => stopTurnOf(keyOf(target))

    // CLI は別のプロセスで DB を書くので、表を読み直し、受信を通した時と前の読みの利用許可より下がった組のターンを止める。
    // 取り消しを止めるより先に行い、止めたターンの後に、許されない待ちの受信が回らないようにする。
    let knownAccess = new Map<string, Access>()
    const enforceAccess = Effect.gen(function* () {
      const rows = yield* listAccess
      yield* interruptDisallowedInbound
      const current = new Map(rows.map((row) => [keyOf(row), row.level]))
      const lowered = [...knownAccess].filter(
        ([key, level]) => accessRank(current.get(key)) < accessRank(level),
      )
      knownAccess = current
      for (const [key] of lowered) yield* stopTurnOf(key)
    })

    const newSession = (message: InboundInput) =>
      Effect.gen(function* () {
        const current = yield* findSession(message)
        if (current) {
          yield* replaceSession(current.id, yield* newSessionRow(message))
          yield* stopActiveTurn(message)
          yield* kick(yield* ensureSession(message))
        }
        return 'new-session' as const
      })

    const stop = (message: InboundInput) =>
      Effect.gen(function* () {
        const session = yield* findSession(message)
        if (session) {
          yield* stopActiveTurn(message)
          yield* interruptUnassignedInbound(message)
        }
        return 'stop' as const
      })

    const receive = (message: InboundInput) =>
      Effect.gen(function* () {
        // 利用許可は受信のたびに DB から読むので、CLI での変更が再起動なしで次の受信から効く。
        const access = yield* getAccess(message)
        const admitted = admission(message, access)
        if (admitted === 'ignored' || admitted === 'not-allowed') return admitted
        // 次の読みまでに行が足されて消えても、この受信のターンを下げた利用許可で止められるようにする。
        const key = keyOf(message)
        if (access && accessRank(access) > accessRank(knownAccess.get(key)))
          knownAccess.set(key, access)
        if (admitted === 'command') {
          // 命令の行は答え済みで保存し、ターンに渡さず、再配達を重複として見分ける。
          const fresh = yield* storeInbound({
            ...message,
            outcome: 'answered',
            answeredAt: new Date(),
          })
          if (!fresh) return 'duplicate' as const
          return message.body.trim() === '/stop' ? yield* stop(message) : yield* newSession(message)
        }
        const session = yield* ensureSession(message)
        const stored = yield* storeInbound(message)
        if (stored && session.status === 'lost') {
          yield* insertOutbound({
            sessionId: session.id,
            turnId: null,
            kind: 'notice',
            body: lostPendingNotice,
            idempotencyKey: `notice:lost-pending:${stored.id}`,
          })
          yield* outbox.notify
          return 'stored' as const
        }
        const pushed = stored
          ? yield* (
              activeTurns.get(keyOf(session))?.accept?.(stored) ?? Effect.succeed(false)
            ).pipe(
              Effect.catchCause((cause) => Effect.as(Effect.logError('push failed', cause), false)),
            )
          : false
        if (!pushed) yield* kick(session)
        return stored ? ('stored' as const) : ('duplicate' as const)
      }).pipe(Effect.provideService(AgentRuntimeDb, db))

    const answerApproval = (id: string, decision: ApprovalDecision) => {
      const answer = approvals.get(id)
      return answer ? Deferred.succeed(answer, decision) : Effect.succeed(false)
    }

    // 起動のたびに移すので、Release の更新でも開発の起動でも、最初のターンより前に移り終える。
    for (const agent of Object.values(config.agents))
      yield* Effect.promise(() => moveConversationDirs(agent.dir))
    const checkAccess = enforceAccess.pipe(
      Effect.catchCause((cause) => Effect.logError('access check failed', cause)),
      Effect.provideService(AgentRuntimeDb, db),
    )
    // 止まっている間に下げた利用許可も、復旧で待ちの受信を回す前に効かせる。
    yield* checkAccess
    const wakeSessions = yield* recover(config.sandbox).pipe(
      Effect.provideService(AgentRuntimeDb, db),
      Effect.orDie,
    )
    yield* outbox.run.pipe(Effect.provideService(AgentRuntimeDb, db), Effect.forkIn(scope))
    yield* checkAccess.pipe(Effect.delay(accessCheckInterval), Effect.forever, Effect.forkIn(scope))
    for (const session of wakeSessions) yield* kick(session)

    return { receive, answerApproval } satisfies RuntimeApi
  })

export class Runtime extends Context.Service<Runtime, RuntimeApi>()(
  '@kurumi/agent-runtime/Runtime',
) {
  static readonly layer = (config: RuntimeConfig): Layer.Layer<Runtime, never, AgentRuntimeDb> =>
    Layer.effect(Runtime, makeRuntime(config))
}
