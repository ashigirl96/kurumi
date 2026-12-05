import { existsSync, rmSync } from 'node:fs'

import {
  Context,
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  Schedule,
  type Scope,
  Semaphore,
} from 'effect'

import {
  type AccessAnswer,
  type AccessRequestRow,
  answerAccessRequestOnce,
  holdFirstMention,
  listUnannounced,
  markAnnounced,
} from './access-requests.ts'
import type { AttachmentRef } from './attachments.ts'
import type { ChannelPort } from './channel.ts'
import type { CheckJob, CheckVerdict } from './check-verdict.ts'
import { addControlRequest } from './control-store.ts'
import { type RequestKinds, makeControl } from './control.ts'
import { logFailureOnChange } from './failure-log.ts'
import { type Policy } from './gate.ts'
import {
  type IndicatorStop,
  type StopOutcome,
  type WorkingIndicator,
  clearIndicator,
} from './indicator.ts'
import { makeKeyedLock } from './keyed-lock.ts'
import { type MaintenanceConfig, makeMaintenance } from './maintenance.ts'
import { sweepOutbox } from './outbound-files.ts'
import {
  type Deliver,
  type OutboundToDeliver,
  Undeliverable,
  footnoteSeparator,
  makeOutbox,
} from './outbound.ts'
import { attachmentsRoot, moveConversationDirs, sessionPaths } from './paths.ts'
import { recover } from './recovery.ts'
import type { Sandbox } from './sandbox.ts'
import { type Rewrite, type ScheduleCard, lastPartCarries } from './schedule-card.ts'
import {
  type ScheduleLimits,
  type ScheduleNoticeRow,
  listUnannouncedNotices,
  markNoticeAnnounced,
  setSchedule,
  stopFromNotice,
  userActor,
} from './schedule-store.ts'
import { sweepSchedules } from './schedule-sweep.ts'
import { type ConversationId, type ConversationStyle, conversationKinds } from './schema.ts'
import { makeSessionDirs, newSessionRow } from './session-setup.ts'
import {
  type Access,
  AgentRuntimeDb,
  type ConversationRow,
  type DbError,
  type NewInboundMessage,
  type SessionRow,
  type StoreError,
  type ThreadOrigin,
  defaultStyle,
  ensureParent,
  ensureThread,
  findBranchSpec,
  findIndicatedTurn,
  findLastTurnEnd,
  findParent,
  findSession,
  findThread,
  getSession,
  hasUnsentOutbound,
  insertSession,
  interruptDisallowedInbound,
  interruptInbound,
  isAllowed,
  listAccess,
  listLiveStagedFolders,
  listSessionsAwaitingHandoff,
  listSessionsWithUnassignedInbound,
  listUnassignedInbound,
  storeInbound,
} from './store.ts'
import { turnInputOf } from './turn-input.ts'
import {
  type AgentConfig,
  type CredentialGatewayPort,
  type TurnControl,
  type TurnGrant,
  runTurn,
} from './turn.ts'
import { finishCheck, recoverChecks, startCheck } from './wake-check.ts'

export { Undeliverable, footnoteSeparator }

export type {
  AgentConfig,
  ChannelPort,
  CredentialGatewayPort,
  Deliver,
  IndicatorStop,
  StopOutcome,
  WorkingIndicator,
  OutboundToDeliver,
  Rewrite,
  ScheduleCard,
  TurnGrant,
}

/** スレッドに加わる前の、そのスレッドの発言 */
export type EarlierMessage = Pick<
  InboundInput,
  | 'platformMessageId'
  | 'sender'
  | 'senderName'
  | 'fromUser'
  | 'mentioned'
  | 'body'
  | 'receivedAt'
  | 'attachments'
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
  /** 付いたファイル。中身は、許された人の発言のとき、ターンが受け取るときに取り込む */
  readonly attachments?: readonly AttachmentRef[]
  /**
   * スレッドの中でのメンションにだけ付く。このスレッドに初めて加わるときに 1 回だけ呼ばれ、
   * 加わる前のそのスレッドの発言を古い順に返す。この受信は含めない。
   */
  readonly earlierInThread?: Effect.Effect<readonly EarlierMessage[]>
}

type ConversationKind = (typeof conversationKinds)[number]

/** 成功で返った時点で受信は DB にコミット済みなので、チャンネルはこれを待ってから ack する */
export type ReceiveOutcome = 'stored' | 'duplicate' | 'ignored' | 'access-requested'

/** interval が無ければ、毎分の頭まで眠る */
export type ScheduleConfig = {
  readonly now?: () => number
  readonly interval?: Duration.Input
}

export type RuntimeConfig = {
  /** 起動の時点で動かす Agent。動いている間の足し引きは `setAgent` と `removeAgent` で行う */
  readonly agents: Readonly<Record<string, AgentConfig>>
  readonly sandbox: Sandbox
  readonly policy?: Policy
  readonly credentialGateway: CredentialGatewayPort
  /** 既定は defaultTurnSlots */
  readonly maxConcurrentTurns?: number
  /** 既定は 30 分 */
  readonly turnTimeout?: Duration.Input
  /** 配達関数を待つ時間。既定は 60 秒 */
  readonly deliveryTimeout?: Duration.Input
  /** 管理の CLI が DB に書いた要求と利用許可を読み直す間隔。既定は 1 秒 */
  readonly requestInterval?: Duration.Input
  /** 予定の回のターンが同時に動ける数。使うたびに読み、全体のターンの枠より 1 つ少ない数で止める。既定は 2 */
  readonly occurrenceSlots?: Effect.Effect<number>
  readonly maintenance?: MaintenanceConfig
  readonly schedule?: ScheduleConfig
  /** 利用者以外の予定の上限と期限。Agent の設定を使うたびに読む。既定は 3 件・30 日 */
  readonly scheduleLimits?: (agent: string) => Effect.Effect<ScheduleLimits>
  /** 無いときと、Promise が落ちたときは sandbox-failed とみなす */
  readonly runCheck?: (job: CheckJob) => Promise<CheckVerdict>
  /** 確認ごとにコンテナを起こすので、同時に流す数を Host 全体で絞る。予定の回の確認と登録の前の試しが同じ枠を取り合う。無いときは絞らない */
  readonly checkSlots?: Semaphore.Semaphore
  /** 表示を出し直す間隔。既定は 30 分（Slack の表示は 1 時間で消える） */
  readonly indicatorRefreshInterval?: Duration.Input
}

export type RuntimeApi = {
  readonly receive: (message: InboundInput) => Effect.Effect<ReceiveOutcome, DbError>
  readonly stopFromIndicator: (request: IndicatorStop) => Effect.Effect<StopOutcome, DbError>
  /** Channel が自分の Agent の名前で呼ぶ口。Host は保存の関数を包まず、これを Channel に渡す */
  readonly inbox: ChannelInbox
  /** 動かす Agent に足す。同じ名前があれば設定を置き換え、走っているターンには次のターンから効く */
  readonly setAgent: (name: string, agent: AgentConfig) => Effect.Effect<void>
  /**
   * 動かす Agent から外す。新しいターンは始まらなくなり、`kurumi stop --agent` と同じに待ちの受信を取り消して走っているターンを止める。
   * 止めたターンが表示を消し、中断の知らせを含む送信を出し終えるまで待つので、呼び出し元は、戻るまで Agent の配達の道を残す。
   */
  readonly removeAgent: (name: string) => Effect.Effect<void, DbError>
}

const deliveryRetryDelay = '1 second'
const requestCheckInterval = '1 second'
const defaultTurnTimeout: Duration.Input = '30 minutes'
const defaultMaintenanceInterval: Duration.Input = '1 minute'
const defaultIndicatorRefreshInterval: Duration.Input = '30 minutes'
const maintenanceSlotPoll = '50 millis'
const removedAgentWait: Duration.Input = '10 seconds'
const defaultOccurrenceSlots = 2
const unrunCheck: CheckVerdict = { kind: 'failed', failure: { kind: 'sandbox-failed' } }

export const defaultTurnSlots = 3

const defaultScheduleLimits = { active: 3, days: 30 } satisfies ScheduleLimits

/** 起こす（ターンを始めるか、走っているターンに押し込む）、残す（会話履歴に残すだけ）、捨てる（保存しない） */
type Delivery = 'wake' | 'keep' | 'drop'

type Place =
  | 'closed'
  | 'dm-timeline'
  | 'dm-threads'
  | 'timeline'
  | 'threads-main'
  | 'threads-joined'
  | 'threads-unjoined'

type Situation = {
  readonly dm: boolean
  readonly style: ConversationStyle
  readonly thread: boolean
  readonly joined: boolean
  /** 親の会話の利用許可。未許可なら undefined */
  readonly access: Access | undefined
}

const deliveryPlaceOf = (s: Situation): Place =>
  s.access === undefined
    ? 'closed'
    : s.dm
      ? s.style === 'timeline'
        ? 'dm-timeline'
        : 'dm-threads'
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
  'dm-timeline': { open: 'wake', mention: 'wake', outsider: 'drop' },
  'dm-threads': { open: 'wake', mention: 'wake', outsider: 'drop' },
  timeline: { open: 'wake', mention: 'wake', outsider: 'keep' },
  'threads-main': { open: 'keep', mention: 'wake', outsider: 'keep' },
  'threads-joined': { open: 'wake', mention: 'wake', outsider: 'keep' },
  'threads-unjoined': { open: 'drop', mention: 'wake', outsider: 'drop' },
}

const threading: Record<
  Place,
  { wakeOpensThread: boolean; readsEarlier: boolean; threadOrigin: ThreadOrigin }
> = {
  closed: { wakeOpensThread: false, readsEarlier: false, threadOrigin: 'user' },
  'dm-timeline': { wakeOpensThread: false, readsEarlier: false, threadOrigin: 'user' },
  'dm-threads': { wakeOpensThread: true, readsEarlier: false, threadOrigin: 'mention' },
  timeline: { wakeOpensThread: false, readsEarlier: false, threadOrigin: 'user' },
  'threads-main': { wakeOpensThread: true, readsEarlier: false, threadOrigin: 'mention' },
  'threads-joined': { wakeOpensThread: false, readsEarlier: false, threadOrigin: 'mention' },
  'threads-unjoined': { wakeOpensThread: false, readsEarlier: true, threadOrigin: 'mention' },
}

const rank = (level: Access | undefined) => (level === undefined ? 0 : level === 'user' ? 1 : 2)

type SessionTarget = { readonly id: string; readonly conversationId: ConversationId }

const toNewInbound = (message: InboundInput, conversationId: ConversationId) => ({
  conversationId,
  platformMessageId: message.platformMessageId,
  sender: message.sender,
  senderName: message.senderName,
  fromUser: message.fromUser,
  mentioned: message.mentioned,
  body: message.body,
  receivedAt: message.receivedAt,
  attachments: message.attachments?.length ? message.attachments : null,
})

const asEarlier = (message: EarlierMessage) => ({
  ...message,
  attachments: message.attachments?.length
    ? message.attachments.map((a) => ({ ...a, earlier: true as const }))
    : null,
})

const accessOf = (conversation: ConversationRow) =>
  Effect.map(findParent(conversation), (parent) => parent?.access ?? undefined)

const makeRuntime = (config: RuntimeConfig) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const scope = yield* Effect.scope
    const agents = new Map(Object.entries(config.agents))
    // 外す Agent の止めたターンが、外し終わるまで配達と表示を使えるよう、外している間も残す。
    const leaving = new Map<string, AgentConfig>()
    // 外した回数を受信の入口で覚え、書いた後に比べる。外して同じ名前で足し直した後も、外す前の受信を見分けられる。
    const removals = new Map<string, number>()
    const removalsOf = (agent: string) => removals.get(agent) ?? 0
    const portOf = (agent: string, channel: string): ChannelPort | undefined =>
      (agents.get(agent) ?? leaving.get(agent))?.channels[channel]
    const outbox = yield* makeOutbox(
      (agent, channel) => portOf(agent, channel)?.deliver,
      deliveryRetryDelay,
      config.deliveryTimeout,
      (agent) => (agents.get(agent) ?? leaving.get(agent))?.dir,
      config.schedule?.now ?? Date.now,
    )

    const noticeListeners = new Map<string, Effect.Effect<void>>()
    const inDb = <A, E>(effect: Effect.Effect<A, E, AgentRuntimeDb>) =>
      effect.pipe(Effect.provideService(AgentRuntimeDb, db))

    const totalTurnSlots = config.maxConcurrentTurns ?? defaultTurnSlots
    const turnSlots = yield* Semaphore.make(totalTurnSlots)
    const conversationLocks = new Map<ConversationId, Semaphore.Semaphore>()
    const lockOf = (key: ConversationId) => {
      const existing = conversationLocks.get(key)
      if (existing) return existing
      const created = Semaphore.makeUnsafe(1)
      conversationLocks.set(key, created)
      return created
    }

    const threadLock = makeKeyedLock()

    const withCheckSlot = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      config.checkSlots?.withPermits(1)(effect) ?? effect
    const { runCheck } = config
    const runTrial =
      runCheck &&
      ((job: CheckJob) => Effect.runPromise(withCheckSlot(Effect.promise(() => runCheck(job)))))

    const turnDeps = {
      sandbox: config.sandbox,
      credentialGateway: config.credentialGateway,
      notifyOutbound: outbox.notify,
      scheduleNow: config.schedule?.now ?? Date.now,
      scheduleLimits: config.scheduleLimits ?? (() => Effect.succeed(defaultScheduleLimits)),
      scheduleNotice: (agent: string) =>
        Effect.forkDetach(noticeListeners.get(agent) ?? Effect.void).pipe(Effect.asVoid),
      runCheck: runTrial,
      turnTimeout: config.turnTimeout ?? defaultTurnTimeout,
      // 関所は、コンテナの中でコードを実行する攻撃者には境界にならないので、既定では全部を通す。
      policy: config.policy ?? (() => 'allow' as const),
      indicatorRefreshInterval: config.indicatorRefreshInterval ?? defaultIndicatorRefreshInterval,
    }

    // 利用許可は親の会話に持つので、実行中のターンは、親の会話の id（スレッドなら親の id）も持つ。
    type ActiveTurn = TurnControl & {
      readonly parentId: ConversationId
      readonly agent: string
      admittedAccess: Access | undefined
    }
    const activeTurns = new Map<ConversationId, ActiveTurn>()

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

    // 生の受信のために、全体のターンの枠を 1 つ残す。
    const occurrenceSlots = (config.occurrenceSlots ?? Effect.succeed(defaultOccurrenceSlots)).pipe(
      Effect.map((slots) => Math.max(1, Math.min(slots, totalTurnSlots - 1))),
    )
    let runningOccurrences = 0
    const releaseOccurrence = Effect.suspend(() => {
      runningOccurrences--
      return kickUnassigned
    })

    const processSessionOnce = (
      target: SessionTarget,
    ): Effect.Effect<SessionTarget | undefined, StoreError, AgentRuntimeDb> =>
      lockOf(target.conversationId).withPermit(turnInSlot(target))

    const turnInSlot = (target: SessionTarget) => {
      const key = target.conversationId
      return takingSlot(
        Effect.gen(function* () {
          const session = yield* getSession(target.id)
          if (session?.status === 'ended') {
            const current = yield* findSession(target.conversationId)
            return current?.status === 'active' ? current : undefined
          }
          if (session?.status !== 'active') return undefined
          const agent = agents.get(session.conversation.agent)
          if (!agent) {
            yield* Effect.logWarning(`no agent named ${session.conversation.agent}; its turns wait`)
            return undefined
          }
          // 止める合図を読む前に置くので、読む間に届いた停止もこのターンに届く。
          const startTurn: Effect.Effect<void, StoreError, AgentRuntimeDb> = Effect.gen(
            function* () {
              if (control.isHeldForReset(session.conversationId)) return
              const access = yield* accessOf(session.conversation)
              const turnControl: ActiveTurn = {
                stop: yield* Deferred.make<'stopped' | 'timeout'>(),
                accept: undefined,
                parentId: session.conversation.parentId ?? session.conversationId,
                agent: session.conversation.agent,
                admittedAccess: access,
              }
              activeTurns.set(key, turnControl)
              const waiting = yield* listUnassignedInbound(session.conversationId, access)
              // 分岐した子の最初のターンは、利用者の受信を待たずに、Handoff だけで始める。
              if (
                waiting.length === 0 &&
                !(yield* listSessionsAwaitingHandoff).some((s) => s.id === session.id)
              )
                return
              // 読む間に停止が届いたら、受信の取り消しと Handoff の消化が済んだ後の状態を、新しい合図で読み直す。
              if (yield* Deferred.isDone(turnControl.stop)) {
                yield* startTurn
                return
              }
              if ((yield* getSession(session.id))?.status !== 'active') return
              // 枠が埋まっていれば待たずに戻り、行は枠が空いたときか次の見回りで拾われる。
              const input = yield* turnInputOf(waiting)
              const occurrence = input.kind === 'occurrence'
              if (occurrence) {
                const slots = yield* occurrenceSlots
                if (runningOccurrences >= slots) return
                runningOccurrences++
              }
              // 見回りが作った Session には置き場所が無く、生の受信の道に fs の待ちを挟むと押し込みが間に合わなくなるので、無いときだけ作る。
              if (!existsSync(sessionPaths(agent.dir, session).workspaceDir))
                yield* makeSessionDirs(agent, session)
              yield* runTurn({ ...turnDeps, agent }, session, input, turnControl).pipe(
                Effect.ensuring(occurrence ? releaseOccurrence : Effect.void),
              )
              for (const child of yield* listSessionsAwaitingHandoff) yield* kick(child)
              // 復旧は会話ごとに 1 回しか起こさないので、ターンの間に残った起こす行は kick で選び直す。
              const after = yield* accessOf(session.conversation)
              if ((yield* listUnassignedInbound(session.conversationId, after)).length > 0)
                yield* kick(session)
              // CLI が会話を見つけられなかったターンは何も実行しておらず、受信は戻されている。次のターンは必ず組み直すので、1 回で終わる。
              if ((yield* findLastTurnEnd(session.id)) === 'resume_unreadable') yield* startTurn
            },
          )
          // 読んでから割り当てるまでに停止が受信を取り消したら、新しい合図で読み直す。
          yield* startTurn.pipe(
            Effect.catchTag('InboundNotAssignable', () => startTurn),
            Effect.ensuring(Effect.sync(() => activeTurns.delete(key))),
          )
          return undefined
        }),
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

    const kickUnassigned = listSessionsWithUnassignedInbound.pipe(
      Effect.flatMap((targets) => Effect.forEach(targets, kick)),
      Effect.catchCause((cause) => Effect.logError('kick of waiting sessions failed', cause)),
      Effect.provideService(AgentRuntimeDb, db),
    )

    const ensureSession = (conversation: ConversationRow, opening?: NewInboundMessage) =>
      Effect.gen(function* () {
        const agent = agents.get(conversation.agent)
        if (!agent) return yield* Effect.die(new Error(`no agent named ${conversation.agent}`))
        let session: SessionRow | undefined = yield* findSession(conversation.id)
        if (!session) {
          yield* insertSession(
            newSessionRow(conversation.id, yield* findBranchSpec(conversation, opening)),
          )
          session = yield* findSession(conversation.id)
        }
        yield* makeSessionDirs(agent, session!)
        return session!
      })

    const stopTurnOf = (key: ConversationId) => {
      const control = activeTurns.get(key)
      return control ? Deferred.succeed(control.stop, 'stopped') : Effect.void
    }
    const stopTurnsOfAgent = (agent: string) =>
      Effect.forEach(
        [...activeTurns].filter(([, control]) => control.agent === agent),
        ([key]) => stopTurnOf(key),
        { discard: true },
      ).pipe(Effect.andThen(maintenance.stopRunsOfAgent(agent)))

    const maintenance = makeMaintenance({
      agents,
      config: config.maintenance,
      scope,
      turnDeps,
      whenSlotIsSpare,
    })

    const addedAt = new Map<string, number>()
    const control = makeControl({
      scope,
      stopTurnOf,
      stopTurnsOfAgent,
      agentAddedSince: (agent, at) => (addedAt.get(agent) ?? 0) >= at.getTime(),
      ensureSession,
      kick,
    })

    const enforceAccess = Effect.gen(function* () {
      // 表が写した許可より古いと、上げただけのターンを止めるので、許可は表より先に写す。
      const running = [...activeTurns.values()].map((turn) => ({
        turn,
        admitted: turn.admittedAccess,
      }))
      const current = new Map((yield* listAccess).map((row) => [row.id, row.access ?? undefined]))
      yield* interruptDisallowedInbound
      for (const { turn, admitted } of running)
        if (rank(current.get(turn.parentId)) < rank(admitted))
          yield* Deferred.succeed(turn.stop, 'stopped')
    })

    const receiveOnce = (
      message: InboundInput,
      removalsSeen: number,
    ): Effect.Effect<ReceiveOutcome, DbError> =>
      Effect.gen(function* () {
        // 利用許可と型は受信のたびに DB から読むので、CLI での変更が再起動なしで次の受信から効く。
        const known = yield* findParent(message)
        const dm = message.conversationKind === 'dm'
        const access = dm ? 'user' : (known?.access ?? undefined)
        const style = known?.style ?? defaultStyle
        const existingThread =
          message.threadRoot === undefined
            ? undefined
            : yield* findThread(message, { kind: 'thread', root: message.threadRoot })
        const place = deliveryPlaceOf({
          dm,
          style,
          thread: message.threadRoot !== undefined,
          joined: existingThread?.joined === true,
          access,
        })
        const delivery = deliveries[place]
        const decision = !isAllowed(access, message.fromUser)
          ? delivery.outsider
          : message.mentioned
            ? delivery.mention
            : delivery.open
        if (decision === 'drop') {
          if (access !== undefined || !message.mentioned) return 'ignored' as const
          yield* holdFirstMention(message)
          return 'access-requested' as const
        }
        if (message.channel === '' || message.room === '' || message.agent === '')
          yield* Effect.die(new Error('empty agent conversation'))
        const parent = yield* ensureParent({
          channel: message.channel,
          agent: message.agent,
          room: message.room,
          kind: message.conversationKind,
          name: message.conversationName,
        })
        const { wakeOpensThread, readsEarlier, threadOrigin } = threading[place]
        const root =
          message.threadRoot ??
          (wakeOpensThread && decision === 'wake' ? message.platformMessageId : undefined)
        // 加わる前の発言は、threads 型のチャンネルのスレッドに初めて加わるときだけ読む。DM は利用者の発言をすべて会話履歴に残し、timeline 型は本流を残している前提で読まないので、型や利用許可を後から変えた部屋では、スレッドの根が履歴に無いことがある。
        const earlier = readsEarlier ? yield* message.earlierInThread ?? Effect.succeed([]) : []
        // Slack から読む間に利用許可が変わったら、スレッドを作る前に判定し直す。
        if (readsEarlier && (yield* findParent(message))?.access !== known?.access)
          return yield* receiveOnce(message, removalsSeen)
        const conversation =
          root === undefined
            ? parent
            : yield* ensureThread(
                parent,
                { kind: 'thread', root },
                threadOrigin,
                earlier.map(asEarlier),
              )
        if (decision === 'keep') {
          const kept = yield* storeInbound({
            ...toNewInbound(message, conversation.id),
            wakes: false,
          })
          return kept ? ('stored' as const) : ('duplicate' as const)
        }
        const received = toNewInbound(message, conversation.id)
        const session = yield* ensureSession(conversation, received)
        const stored = yield* storeInbound(received)
        if (stored && removalsOf(message.agent) !== removalsSeen) {
          yield* interruptInbound(stored.id)
          return 'stored' as const
        }
        const running = activeTurns.get(session.conversationId)
        // 下げる前の利用許可のターンには押し込まない。読み直しが止める。
        const pushed =
          stored && running && rank(running.admittedAccess) <= rank(access)
            ? yield* (running.accept?.(stored) ?? Effect.succeed(false)).pipe(
                Effect.catchCause((cause) =>
                  Effect.as(Effect.logError('push failed', cause), false),
                ),
              )
            : false
        if (pushed && running && !isAllowed(running.admittedAccess, message.fromUser))
          running.admittedAccess = access
        if (!pushed) yield* kick(session)
        return stored ? ('stored' as const) : ('duplicate' as const)
      }).pipe(Effect.provideService(AgentRuntimeDb, db))

    // 加わっていないスレッドで、行を書く前に着いたメンションの無い発言は捨てられるので、同じスレッドの受信は 1 本ずつ流す。
    const receive = (message: InboundInput) => {
      const removalsSeen = removalsOf(message.agent)
      return message.threadRoot === undefined
        ? receiveOnce(message, removalsSeen)
        : threadLock.withLock(
            JSON.stringify([message.channel, message.agent, message.room, message.threadRoot]),
            receiveOnce(message, removalsSeen),
          )
    }

    const stopFromIndicator = (request: IndicatorStop) =>
      Effect.gen(function* () {
        const turn = yield* findIndicatedTurn(request)
        if (!turn) {
          yield* clearIndicator(portOf(request.agent, request.channel)?.indicator, request)
          return 'no-turn' as const
        }
        if (!isAllowed(turn.access, request.fromUser)) return 'not-allowed' as const
        yield* addControlRequest({
          kind: 'stop',
          agent: request.agent,
          conversationId: turn.conversationId,
        })
        return 'requested' as const
      }).pipe(Effect.provideService(AgentRuntimeDb, db))

    // 起動のたびに移すので、Release の更新でも開発の起動でも、最初のターンより前に移り終える。
    // 起動時に走っているターンは無いので、前の Host が残した受信の添付ファイルは誰のものでもない。
    for (const agent of agents.values()) {
      yield* Effect.promise(() => moveConversationDirs(agent.dir))
      rmSync(attachmentsRoot(agent.dir), { recursive: true, force: true })
    }
    const logRequestFailure = logFailureOnChange('control request failed')
    const checkRequests = (kinds: RequestKinds) =>
      control
        .handleRequests(kinds)
        .pipe(logRequestFailure, Effect.provideService(AgentRuntimeDb, db))
    const checkMaintenance = maintenance.sweepConsolidation.pipe(
      logFailureOnChange('maintenance sweep failed'),
      Effect.provideService(AgentRuntimeDb, db),
    )
    const scheduleNow = turnDeps.scheduleNow
    const runOneCheck = (occurrenceId: number) =>
      Effect.gen(function* () {
        const job = yield* startCheck(occurrenceId, scheduleNow())
        if (job === 'late') yield* outbox.notify
        if (job === 'late' || !job) return
        const verdict = yield* Effect.tryPromise(async () => runCheck?.(job) ?? unrunCheck).pipe(
          Effect.catch((error) =>
            Effect.logError(`wake check of occurrence ${occurrenceId} threw`, error).pipe(
              Effect.as(unrunCheck),
            ),
          ),
        )
        const done = yield* finishCheck(occurrenceId, verdict, scheduleNow())
        if (done?.target) yield* kick(done.target)
        if (done?.outbound) yield* outbox.notify
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`wake check of occurrence ${occurrenceId} failed`, cause),
        ),
        Effect.provideService(AgentRuntimeDb, db),
      )
    // Host は Kurumi Home ごとに 1 つなので、ここに無い checking の回は、前の Host の残りか書き終えずに落ちた回
    const ownedChecks = new Set<number>()
    // 確認は外への要求を待つので、見回りを止めないよう別の fiber で流す
    const queueChecks = (occurrenceIds: readonly number[]) =>
      Effect.forEach(
        occurrenceIds,
        (id) =>
          Effect.sync(() => void ownedChecks.add(id)).pipe(
            Effect.andThen(
              withCheckSlot(runOneCheck(id)).pipe(
                Effect.ensuring(Effect.sync(() => void ownedChecks.delete(id))),
                Effect.forkIn(scope),
              ),
            ),
          ),
        { discard: true },
      )
    // 残った checking の回は前の回が動いていると数えられて次の回を overlap にするので、見回りのたびにその前に片付ける
    const recoverWakeChecks = Effect.gen(function* () {
      const recovered = yield* recoverChecks(scheduleNow(), ownedChecks)
      if (recovered.outbound) yield* outbox.notify
      yield* queueChecks(recovered.queued)
    }).pipe(
      logFailureOnChange('wake check recovery failed'),
      Effect.provideService(AgentRuntimeDb, db),
    )
    const checkSchedules = Effect.gen(function* () {
      const swept = yield* sweepSchedules(scheduleNow())
      for (const target of swept.targets) yield* kick(target)
      for (const agent of swept.noticeAgents) yield* turnDeps.scheduleNotice(agent)
      if (swept.outbound) yield* outbox.notify
      yield* queueChecks(swept.checks)
      // 見回りの commit の後で落ちた分と、予定の回の枠を待っていた分を拾う。
      yield* kickUnassigned
    }).pipe(logFailureOnChange('schedule sweep failed'), Effect.provideService(AgentRuntimeDb, db))
    const checkAccess = enforceAccess.pipe(
      logFailureOnChange('access check failed'),
      Effect.provideService(AgentRuntimeDb, db),
    )
    // 止まっている間に下げた利用許可も、復旧で待ちの受信を回す前に効かせる。
    yield* checkAccess
    // やり直しは、復旧が未完了のターンを閉じた後に始める。やり直しが起こしたターンを閉じてしまわないため。
    yield* checkRequests('stops')
    const wakeSessions = yield* recover(
      config.sandbox,
      maintenance.discardSession,
      (target) => portOf(target.agent, target.channel)?.indicator,
    ).pipe(Effect.provideService(AgentRuntimeDb, db), Effect.orDie)
    // 届けるのを待つ行が参照しない送信の置き場は、前の Host が残したもの。
    const stagedInUse = yield* listLiveStagedFolders.pipe(
      Effect.provideService(AgentRuntimeDb, db),
      Effect.orDie,
    )
    for (const agent of agents.values())
      yield* Effect.promise(() => sweepOutbox(agent.dir, stagedInUse))
    yield* outbox.run.pipe(Effect.provideService(AgentRuntimeDb, db), Effect.forkIn(scope))
    yield* checkAccess.pipe(
      Effect.delay(config.requestInterval ?? requestCheckInterval),
      Effect.forever,
      Effect.forkIn(scope),
    )
    yield* checkRequests('all')
    // CLI は Host の外から送信の箱を起こせないので、CLI が積んだカードの行もここで拾う。
    const sweepCliWrites = checkRequests('all').pipe(Effect.andThen(outbox.notify))
    yield* sweepCliWrites.pipe(
      Effect.delay(config.requestInterval ?? requestCheckInterval),
      Effect.forever,
      Effect.forkIn(scope),
    )
    // 止まっていた間に夜が過ぎた Agent も、同じ判定で拾う。
    yield* checkMaintenance
    yield* checkMaintenance.pipe(
      Effect.delay(config.maintenance?.interval ?? defaultMaintenanceInterval),
      Effect.forever,
      Effect.forkIn(scope),
    )
    const patrol = recoverWakeChecks.pipe(Effect.andThen(checkSchedules))
    yield* patrol
    yield* Effect.suspend(() =>
      Effect.sleep(config.schedule?.interval ?? 60_000 - (scheduleNow() % 60_000)),
    ).pipe(Effect.andThen(patrol), Effect.forever, Effect.forkIn(scope))
    for (const session of wakeSessions) yield* kick(session)

    const setAgent = (name: string, agent: AgentConfig) =>
      Effect.promise(() => moveConversationDirs(agent.dir)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (!agents.has(name)) addedAt.set(name, Date.now())
            agents.set(name, agent)
          }),
        ),
      )

    // 外してから止めるので、止める間に予定の回や整理が、この Agent のターンを新しく始めない。
    const removeAgent = (name: string) =>
      Effect.sync(() => {
        const current = agents.get(name)
        if (current) leaving.set(name, current)
        agents.delete(name)
        removals.set(name, removalsOf(name) + 1)
      }).pipe(
        Effect.andThen(control.stopAgent(name)),
        Effect.andThen(
          Effect.gen(function* () {
            if (
              [...activeTurns.values()].some((turn) => turn.agent === name) ||
              (yield* hasUnsentOutbound(name))
            )
              yield* Effect.fail('not finished')
          }).pipe(
            Effect.retry(Schedule.spaced(maintenanceSlotPoll)),
            Effect.timeout(removedAgentWait),
            Effect.ignore,
          ),
        ),
        Effect.ensuring(Effect.sync(() => void leaving.delete(name))),
        Effect.provideService(AgentRuntimeDb, db),
      )

    const inbox: ChannelInbox = {
      receive,
      stopFromIndicator,
      accessRequests: {
        unannounced: (agent) => inDb(listUnannounced(agent)),
        announced: (id, dmTs) => inDb(markAnnounced(id, dmTs)),
        answer: (agent, id, answer, by) => inDb(answerAccessRequestOnce(agent, id, answer, by)),
      },
      scheduleNotices: {
        unannounced: (agent) => inDb(listUnannouncedNotices(agent)),
        announced: (id, room, ts) => inDb(markNoticeAnnounced(id, room, ts)),
        stop: (agent, id, dm) => inDb(stopFromNotice(agent, id, dm, Date.now())),
        onNotice: (agent, announce) =>
          Effect.acquireRelease(
            Effect.sync(() => void noticeListeners.set(agent, announce)),
            () => Effect.sync(() => void noticeListeners.delete(agent)),
          ),
      },
      schedulePosts: {
        carries: (agent, room, ts, id) => inDb(lastPartCarries(agent, room, ts, id)),
        switchDelivery: (id, user, delivery) =>
          inDb(setSchedule(id, userActor(user), { delivery })),
      },
    }

    return { receive, stopFromIndicator, inbox, setAgent, removeAgent } satisfies RuntimeApi
  })

/** Channel から Runtime への口。保存の関数は Agent を引数に取り、Channel は自分の Agent の名前で呼ぶ */
export type ChannelInbox = {
  readonly receive: RuntimeApi['receive']
  readonly stopFromIndicator: RuntimeApi['stopFromIndicator']
  readonly accessRequests: {
    readonly unannounced: (agent: string) => Effect.Effect<readonly AccessRequestRow[], unknown>
    readonly announced: (id: number, dmTs: string) => Effect.Effect<void, unknown>
    readonly answer: (
      agent: string,
      id: number,
      answer: AccessAnswer,
      by: string,
    ) => Effect.Effect<AccessRequestRow | undefined, unknown>
  }
  readonly scheduleNotices: {
    readonly unannounced: (agent: string) => Effect.Effect<readonly ScheduleNoticeRow[], unknown>
    readonly announced: (id: number, room: string, ts: string) => Effect.Effect<void, unknown>
    readonly stop: (
      agent: string,
      id: number,
      dm: { readonly room: string; readonly ts: string },
    ) => Effect.Effect<ScheduleNoticeRow | undefined, unknown>
    /** 新しい予定の知らせが出たときに、`announce` を呼ぶ。scope を閉じると外れる */
    readonly onNotice: (
      agent: string,
      announce: Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>
  }
  readonly schedulePosts: {
    readonly carries: (
      agent: string,
      room: string,
      ts: string,
      id: number,
    ) => Effect.Effect<boolean, unknown>
    readonly switchDelivery: (
      id: number,
      user: string,
      delivery: 'here' | 'new-post',
    ) => Effect.Effect<unknown, unknown>
  }
}

export class Runtime extends Context.Service<Runtime, RuntimeApi>()(
  '@kurumi/agent-runtime/Runtime',
) {
  static readonly layer = (config: RuntimeConfig): Layer.Layer<Runtime, never, AgentRuntimeDb> =>
    Layer.effect(Runtime, makeRuntime(config))
}
