import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { Context, Deferred, type Duration, Effect, Layer, Semaphore } from 'effect'

import {
  type ApprovalDecision,
  type ApprovalRequest,
  type Policy,
  type ToolDecision,
} from './gate.ts'
import { type Deliver, type OutboundToDeliver, makeOutbox } from './outbound.ts'
import { recover } from './recovery.ts'
import type { Sandbox } from './sandbox.ts'
import {
  AgentRuntimeDb,
  type SessionRow,
  type DbError,
  findSession,
  getSession,
  insertOutbound,
  insertSession,
  interruptUnassignedInbound,
  listUnassignedInbound,
  replaceSession,
  storeInbound,
} from './store.ts'
import { type CredentialGatewayPort, type TurnControl, type TurnGrant, runTurn } from './turn.ts'

export type {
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
  readonly platformMessageId: string
  readonly sender: string
  readonly body: string
  readonly receivedAt: Date
}

/** `receive` が成功で返った時点で、受信は DB にコミット済み。チャンネルはこれを待ってから ack する。 */
export type ReceiveOutcome = 'stored' | 'duplicate' | 'stop' | 'new-session'

export type RuntimeConfig = {
  /** `sessions/<sessionId>/cfg` と `workspaces/<agent>/<channel>/<conversation>/{work,home}` を置く */
  readonly dataDir: string
  readonly agent: string
  /** エージェントの指示。Claude Code の既定のシステムプロンプトの後ろに足す */
  readonly instructions?: string
  readonly sandbox: Sandbox
  readonly channels: Readonly<Record<string, Deliver>>
  readonly onApprovalRequest: (request: ApprovalRequest) => Effect.Effect<void>
  readonly policy?: Policy
  readonly credentialGateway: CredentialGatewayPort
  readonly model?: string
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
const defaultTurnTimeout: Duration.Input = '30 minutes'
const defaultApprovalTimeout: Duration.Input = '15 minutes'
const lostPendingNotice =
  '会話の記録を読めないため、今は答えられません。/new で新しいセッションを始めると、待っているメッセージに答えます（それまでの会話の文脈は引き継がれません）。'

const encodePathSegment = (segment: string) => encodeURIComponent(segment).replaceAll('.', '%2E')

type Conversation = { readonly channel: string; readonly conversation: string }
const keyOf = (target: Conversation) => JSON.stringify([target.channel, target.conversation])

type SessionTarget = Conversation & { readonly id: string }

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
      model: config.model,
      instructions: config.instructions,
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
              const current = yield* findSession(target.channel, target.conversation)
              return current?.status === 'active' ? current : undefined
            }
            if (session?.status !== 'active') return undefined
            // 読んだ後に止める合図を置くので、読む前の /stop は受信の取り消しだけで、このターンを止めない。
            const startTurn = Effect.gen(function* () {
              const [first, ...rest] = yield* listUnassignedInbound(
                session.channel,
                session.conversation,
              )
              if (!first) return
              const control: TurnControl = {
                stop: yield* Deferred.make<'stopped' | 'timeout'>(),
                accept: undefined,
              }
              activeTurns.set(key, control)
              if ((yield* getSession(session.id))?.status !== 'active') return
              yield* runTurn(turnDeps, session, [first, ...rest], control)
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

    const newSessionRow = (channel: string, conversation: string) =>
      Effect.gen(function* () {
        const segments = [config.agent, channel, conversation]
        if (segments.includes('')) yield* Effect.die(new Error('empty workspace key'))
        const id = crypto.randomUUID()
        const conversationDir = join(
          config.dataDir,
          'workspaces',
          ...segments.map(encodePathSegment),
        )
        return {
          id,
          channel,
          conversation,
          agent: config.agent,
          configDir: join(config.dataDir, 'sessions', id, 'cfg'),
          // Session ごとに分けると /new のたびに clone し直しになり、エージェントごとにまとめると別の会話のターンが同時に書く。
          workspaceDir: join(conversationDir, 'work'),
          homeDir: join(conversationDir, 'home'),
          status: 'active',
        } as const
      })

    const ensureSession = (channel: string, conversation: string) =>
      Effect.gen(function* () {
        let session: SessionRow | undefined = yield* findSession(channel, conversation)
        if (!session) {
          yield* insertSession(yield* newSessionRow(channel, conversation))
          session = yield* findSession(channel, conversation)
        }
        const found = session!
        yield* Effect.promise(async () => {
          await mkdir(found.configDir, { recursive: true })
          await mkdir(found.workspaceDir, { recursive: true })
          await mkdir(found.homeDir, { recursive: true })
        })
        return found
      })

    const stopActiveTurn = (target: Conversation) => {
      const control = activeTurns.get(keyOf(target))
      return control ? Deferred.succeed(control.stop, 'stopped') : Effect.void
    }

    const newSession = (message: InboundInput) =>
      Effect.gen(function* () {
        const current = yield* findSession(message.channel, message.conversation)
        if (current) {
          yield* replaceSession(
            current.id,
            yield* newSessionRow(message.channel, message.conversation),
          )
          yield* stopActiveTurn(message)
          yield* kick(yield* ensureSession(message.channel, message.conversation))
        }
        return 'new-session' as const
      })

    const stop = (message: InboundInput) =>
      Effect.gen(function* () {
        const session = yield* findSession(message.channel, message.conversation)
        if (session) {
          yield* stopActiveTurn(message)
          yield* interruptUnassignedInbound(message.channel, message.conversation)
        }
        return 'stop' as const
      })

    const receive = (message: InboundInput) =>
      Effect.gen(function* () {
        const command = message.body.trim()
        if (command === '/stop' || command === '/new') {
          // 命令の行は答え済みで保存し、ターンに渡さず、再配達を重複として見分ける。
          const fresh = yield* storeInbound({
            ...message,
            outcome: 'answered',
            answeredAt: new Date(),
          })
          if (!fresh) return 'duplicate' as const
          return command === '/stop' ? yield* stop(message) : yield* newSession(message)
        }
        const session = yield* ensureSession(message.channel, message.conversation)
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

    const wakeSessions = yield* recover(config.sandbox).pipe(
      Effect.provideService(AgentRuntimeDb, db),
      Effect.orDie,
    )
    yield* outbox.run.pipe(Effect.provideService(AgentRuntimeDb, db), Effect.forkIn(scope))
    for (const session of wakeSessions) yield* kick(session)

    return { receive, answerApproval } satisfies RuntimeApi
  })

export class Runtime extends Context.Service<Runtime, RuntimeApi>()(
  '@kurumi/agent-runtime/Runtime',
) {
  static readonly layer = (config: RuntimeConfig): Layer.Layer<Runtime, never, AgentRuntimeDb> =>
    Layer.effect(Runtime, makeRuntime(config))
}
