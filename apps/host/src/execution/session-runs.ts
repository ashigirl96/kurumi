import type { GrantSnapshot } from '@kurumi/connections/model'
import {
  AgentNotFound,
  type Message,
  RequestNotFound,
  MessageRejected,
  type Request,
  type RequestStatus,
  type Run,
  RunNotFound,
  type RunStatus,
  type Session,
  SessionBusy,
  type SessionDetail,
  SessionNotFound,
  ShellRejected,
} from '@kurumi/host-api'
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, FiberMap, Option } from 'effect'

import {
  type AgentRun,
  AgentSandbox,
  type Prompt,
  type RunReport,
  RunSetupError,
  type RunSetup,
  type ShellProcess,
  type ShellRequest,
} from '../agent-sandbox/service.ts'
import { agentIdOf } from '../agents.ts'
import {
  type KurumiDb,
  newId,
  type OccurrenceIds,
  type StoredMessage,
  type StoredRequest,
} from '../db/kurumi-db.ts'
import { prepareRemoval, removeSessionDir } from '../home.ts'
import {
  type RemarkOperations,
  RemarkNotRecorded,
  type RequestOrigin,
  type RunTags,
} from '../internal-api.ts'
import { type Revocations } from './revocation.ts'

type RunSettings = Omit<RunSetup, 'resume' | 'internalApi' | 'revoked'>
type ShellSettings = Pick<ShellRequest, 'credentials' | 'deniedHosts' | 'codemodeConfig'>

/** 登録と同じ同期の区間で読んだ Grant の写し。読めなかった理由は、Run の失敗の理由になる */
type Grants = Effect.Effect<GrantSnapshot, RunSetupError>

/** `exited` は Agent Sandbox を消し終えてから終わり、Host が止めたときは `undefined` */
type ShellSession = {
  readonly write: ShellProcess['write']
  readonly resize: ShellProcess['resize']
  readonly exited: Effect.Effect<number | undefined>
  readonly close: Effect.Effect<void>
}

const stopTimeout = Duration.seconds(5)

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const rejected = (e: unknown) =>
  e instanceof ShellRejected ? e : new ShellRejected({ message: messageOf(e) })

const reasonOf = (cause: Cause.Cause<unknown>) => {
  const e = Cause.squash(cause)
  return e instanceof RunSetupError ? e.message : Cause.pretty(cause)
}

type FinishedStatus = Exclude<RunStatus, { readonly _tag: 'running' }>

const started = (id: string) => Effect.logInfo(`run ${id} started`)

type RunPhase = 'prompted' | 'accepting' | 'closing' | 'stopping'

type Live = {
  readonly sessionId: string
  readonly agentId: string
  readonly origin: RequestOrigin
  phase: RunPhase
  readonly sent: Set<string>
  readonly agent: AgentRun
  readonly grants: Grants
  readonly revoked: AbortSignal
  readonly leave: () => void
  events: Run['events']
  toolCalls: Run['toolCalls']
}

export type SessionRunOperations = RemarkOperations & {
  readonly listRuns: Effect.Effect<readonly Run[]>
  readonly getRun: (id: string) => Effect.Effect<Run, RunNotFound>
  readonly cancelRun: (id: string) => Effect.Effect<Run, RunNotFound>
  readonly sendMessage: (input: {
    readonly text: string
    readonly sessionId?: string | undefined
    /** 新しい Session の Agent の名前。省くと Default Agent。`sessionId` と同時には渡せない */
    readonly agent?: string | undefined
  }) => Effect.Effect<Request, MessageRejected | SessionNotFound | SessionBusy | AgentNotFound>
  readonly getRequest: (id: string) => Effect.Effect<Request, RequestNotFound>
  readonly listSessions: (agent?: string) => Effect.Effect<readonly Session[], AgentNotFound>
  readonly getSession: (id: string) => Effect.Effect<SessionDetail, SessionNotFound>
  readonly removeSession: (id: string) => Effect.Effect<void, SessionNotFound | SessionBusy>
  readonly openShell: (input: {
    readonly sessionId: string | undefined
    /** Agent の名前。省くと Session の Agent、Session も省くと Default Agent。Session の Agent と食い違えば断る */
    readonly agent?: string | undefined
    readonly columns: number
    readonly rows: number
    readonly output: (bytes: Uint8Array) => void
  }) => Effect.Effect<ShellSession, SessionNotFound | SessionBusy | AgentNotFound | ShellRejected>
}

export const makeSessionRuns = Effect.fnUntraced(function* ({
  home,
  db,
  grantsOf,
  settings,
  shellSettings,
  precheck,
  internalUrl,
  runTags,
  revocations,
}: {
  readonly home: string
  readonly db: KurumiDb
  /** Agent の Grant を読む。取り消しの対象への登録と同じ同期の区間で、Run と Shell ごとに 1 度だけ呼ぶ */
  readonly grantsOf: (agentId: string) => GrantSnapshot
  /** Grant の写しから Run の材料を作る。モデルの Grant が無ければ断る */
  readonly settings: (agentId: string, snapshot: GrantSnapshot) => Effect.Effect<RunSettings, RunSetupError>
  /** Shell は Agent を動かさないので、モデルの Grant を求めず、`kurumi` Plugin と Action の案内も渡さない */
  readonly shellSettings: (snapshot: GrantSnapshot) => Effect.Effect<ShellSettings, RunSetupError>
  /** 準備で必ず失敗する Message を、Docker に触れずに断る */
  readonly precheck: (agentId: string) => Effect.Effect<void, RunSetupError>
  readonly internalUrl: Effect.Effect<string>
  readonly runTags: RunTags
  readonly revocations: Revocations
}) {
  const clock = yield* Clock.Clock
  const sandbox = yield* AgentSandbox
  // Host が止まると、走っている Run の fiber を中断し、その片付けを待つ
  const fibers = yield* FiberMap.make<string>()
  // Run の記録と fiber の登録の間に止める要求が入らないよう、同期で fork する
  const fork = yield* FiberMap.runtime(fibers)()
  // 利用者が止めた Run。中断を interrupted（user）と interrupted（host）に分ける
  const cancelled = new Set<string>()
  const live = new Map<string, Live>()
  // Host が唯一の実行主体なので、Session の排他はメモリで足りる
  const busy = new Map<string, SessionBusy['reason']>()
  // Run を始める前の古い Agent Sandbox の確認の結果。確認の間に同じ Session へ送られた Message は、これを待ってから振り分け直す
  const checks = new Map<string, Deferred.Deferred<void, SessionBusy>>()
  // 次の Run の要求。永続化せず、Host を起こし直すと消える
  const nextRun = new Set<string>()
  // Host を止める間は次の Run を始めない。fiber を中断する前に立てる
  let hostStopping = false
  yield* Effect.addFinalizer(() => Effect.sync(() => void (hostStopping = true)))
  const toRun = (r: Run): Run => {
    const l = live.get(r.id)
    return l === undefined ? r : { ...r, events: l.events, toolCalls: l.toolCalls }
  }
  const waiting = (m: Pick<Request, 'id' | 'sessionId'>): RequestStatus => {
    const held = busy.get(m.sessionId)
    return held?._tag === 'running' && live.get(held.runId)?.sent.has(m.id)
      ? { _tag: 'delivered', runId: held.runId }
      : {
          _tag: 'pending',
          // Shell は閉じても Run を始めないので、待ちの Message を処理する Run の予定ではない
          scheduled: (held !== undefined && held._tag !== 'shell') || nextRun.has(m.sessionId),
        }
  }
  const toRequest = ({ outcome, ...m }: StoredRequest): Request => ({
    ...m,
    status: outcome ?? waiting(m),
  })
  const toMessage = (m: StoredMessage): Message => (m._tag === 'request' ? toRequest(m) : m)
  const sessionOf = (id: string): Session | undefined => {
    const stored = db.session(id)
    if (stored === undefined) return undefined
    const reason = busy.get(id)
    return {
      ...stored,
      ...(reason?._tag === 'running' ? { runningRunId: reason.runId } : {}),
    }
  }
  const findSession = (id: string) => {
    const session = sessionOf(id)
    return session ? Effect.succeed(session) : Effect.fail(new SessionNotFound({ id }))
  }
  const release = (id: string) => Effect.sync(() => busy.delete(id))
  const holdShell = (sessionId: string | undefined) =>
    Effect.acquireRelease(
      Effect.suspend((): Effect.Effect<void, SessionNotFound | SessionBusy> => {
        if (sessionId === undefined) return Effect.void
        if (sessionOf(sessionId) === undefined)
          return Effect.fail(new SessionNotFound({ id: sessionId }))
        const held = busy.get(sessionId)
        if (held !== undefined) return Effect.fail(new SessionBusy({ id: sessionId, reason: held }))
        busy.set(sessionId, { _tag: 'shell' })
        return Effect.void
      }),
      () =>
        Effect.sync(() => {
          if (sessionId !== undefined && busy.get(sessionId)?._tag === 'shell')
            busy.delete(sessionId)
        }),
    )
  /** 失敗と中断では排他を外し、成功した `use` が排他を外す役目を引き継ぐ */
  const hold = <A, E>(
    id: string,
    reason: SessionBusy['reason'],
    use: Effect.Effect<A, E>,
    restore: <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) => Effect.Effect<X, Y, Z>,
  ) => {
    const check = Deferred.makeUnsafe<void, SessionBusy>()
    if (reason._tag === 'staleSandbox') checks.set(id, check)
    return restore(
      sandbox.clear(id).pipe(
        Effect.tapError((e) =>
          Effect.logWarning(`could not confirm the old agent sandbox of ${id} is gone`, e),
        ),
        Effect.mapError(() => new SessionBusy({ id, reason: { _tag: 'staleSandbox' } })),
        Effect.tapError((e) => Deferred.fail(check, e)),
      ),
    ).pipe(
      Effect.andThen(use),
      Effect.onError(() => release(id)),
      Effect.ensuring(
        Effect.sync(() => {
          if (checks.get(id) === check) checks.delete(id)
          Deferred.doneUnsafe(check, Effect.void)
        }),
      ),
    )
  }
  const claim = <A, E>(id: string, reason: SessionBusy['reason'], use: Effect.Effect<A, E>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // 排他を取るのと同じ同期の区間で確かめ、消し終えた Session に書かない
        yield* findSession(id)
        const held = busy.get(id)
        if (held) return yield* new SessionBusy({ id, reason: held })
        busy.set(id, reason)
        return yield* hold(id, reason, use, restore)
      }),
    )
  const onReport = (l: Live, runId: string, report: RunReport) => {
    if (report._tag === 'Event') {
      l.events = [...l.events, report.event]
      return
    }
    if (report._tag === 'ToolCalls') {
      l.toolCalls = report.toolCalls
      return
    }
    const recorded = db.recordResult({
      runId,
      createdAt: clock.currentTimeMillisUnsafe(),
      ...report.reply,
    })
    if (recorded === 'unmatched') return
    // 渡した Message に返事が無ければ、それも Session の待ちの Message に数える
    if (
      l.phase === 'prompted' ||
      (l.phase === 'accepting' && db.pendingMessages(l.sessionId).length === 0)
    ) {
      l.phase = 'closing'
      l.agent.end()
    }
  }
  const finish =
    (id: string, sessionId: string, l: Live) => (exit: Exit.Exit<unknown, unknown>) => {
      // 失敗の result の後に入力を終えると CLI は exit 1 で終わるので、成功は CLI の終わり方でなく、締め切ったかで決める
      const status: FinishedStatus =
        l.phase === 'stopping'
          ? { _tag: 'interrupted', by: cancelled.delete(id) ? 'user' : 'host' }
          : l.phase === 'closing'
            ? { _tag: 'succeeded' }
            : {
                _tag: 'failed',
                reason: Exit.isSuccess(exit)
                  ? 'the agent ended before it answered every message'
                  : reasonOf(exit.cause),
              }
      return l.agent.outcome.pipe(
        Effect.flatMap((outcome) =>
          Effect.try(() => {
            const pending = new Set(db.pendingAmong([...l.sent]))
            return db.finishRun({
              runId: id,
              status,
              finishedAt: clock.currentTimeMillisUnsafe(),
              lastUuid: outcome.resume ?? null,
              detail: { events: l.events, toolCalls: l.toolCalls },
              unread: new Set([...outcome.unread].filter((m) => pending.has(m))),
            })
          }),
        ),
        Effect.catch((e) => Effect.logWarning(`could not record run ${id}`, e)),
        Effect.andThen(
          Effect.sync(() => {
            l.agent.end()
            l.leave()
            live.delete(id)
            const again = nextRun.delete(sessionId) && !hostStopping
            // 排他を一瞬でも空けると、次の Run が取る前に Shell が入れる
            if (again) busy.set(sessionId, { _tag: 'staleSandbox' })
            else busy.delete(sessionId)
            return again
          }),
        ),
        Effect.tap(() => Effect.logInfo(`run ${id} ${status._tag}`)),
        Effect.flatMap((again) =>
          again
            ? Effect.uninterruptibleMask((restore) =>
                hold(
                  sessionId,
                  { _tag: 'staleSandbox' },
                  Effect.try(() => startRun(sessionId)).pipe(Effect.tap(started)),
                  restore,
                ),
              ).pipe(
                Effect.catch((e) =>
                  Effect.logWarning(`could not start the next run of session ${sessionId}`, e),
                ),
              )
            : Effect.void,
        ),
      )
    }
  const runFiber = (id: string, sessionId: string, l: Live) =>
    Effect.gen(function* () {
      const { credentials, deniedHosts, codemodeConfig, actionGuide } = yield* l.grants.pipe(
        Effect.flatMap((snapshot) => settings(l.agentId, snapshot)),
      )
      const url = yield* internalUrl
      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          runTags.issue({ runId: id, sessionId, agentId: l.agentId, origin: l.origin }),
        ),
        (tag) =>
          l.agent.run({
            resume: db.latestUuid(sessionId),
            credentials,
            deniedHosts,
            codemodeConfig,
            actionGuide,
            revoked: l.revoked,
            internalApi: { url, tag },
          }),
        (tag) => Effect.sync(() => runTags.revoke(tag)),
      )
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          l.phase = 'stopping'
        }),
      ),
      Effect.onExit(finish(id, sessionId, l)),
    )
  const stop = Effect.fnUntraced(function* (id: string, l: Live) {
    // 止めている最中に受け付けた Message の次の Run を、2 度目の取り消しで消さない
    if (l.phase !== 'stopping') {
      l.phase = 'stopping'
      nextRun.delete(l.sessionId)
    }
    const ended = yield* Effect.gen(function* () {
      if (!(yield* l.agent.interrupt)) return false
      l.agent.end()
      const fiber = FiberMap.getUnsafe(fibers, id)
      if (Option.isSome(fiber)) yield* Fiber.await(fiber.value)
      return true
    }).pipe(Effect.timeoutOption(stopTimeout), Effect.map(Option.getOrElse(() => false)))
    if (!ended) yield* FiberMap.remove(fibers, id)
  })
  const readGrants = (agentId: string): Grants => {
    try {
      return Effect.succeed(grantsOf(agentId))
    } catch (e) {
      return Effect.fail(new RunSetupError(messageOf(e)))
    }
  }
  /** 取り消された Run は、利用者の中断と同じに記録する。Credential Gateway は合図で止まるので、ここは Run の停止だけ */
  const revoke = (id: string) => {
    const l = live.get(id)
    if (l === undefined) return
    cancelled.add(id)
    if (l.phase !== 'stopping') {
      l.phase = 'stopping'
      nextRun.delete(l.sessionId)
    }
    fork(`revoke-${id}`, stop(id, l))
  }
  const makeLive = (
    id: string,
    sessionId: string,
    phase: RunPhase,
    origin: RequestOrigin,
    prompts: readonly Prompt[],
    sent: Iterable<string>,
  ) => {
    const agentId = db.agentOfSession(sessionId)!
    const enrolled = revocations.enroll(
      agentId,
      () => revoke(id),
      () => readGrants(agentId),
    )
    const l: Live = {
      sessionId,
      agentId,
      origin,
      phase,
      sent: new Set(sent),
      agent: sandbox.start({
        runId: id,
        sessionId,
        agentId,
        prompts,
        report: (report) => onReport(l, id, report),
      }),
      grants: enrolled.grants,
      revoked: enrolled.signal,
      leave: enrolled.leave,
      events: [],
      toolCalls: [],
    }
    live.set(id, l)
    busy.set(sessionId, { _tag: 'running', runId: id })
    fork(id, runFiber(id, sessionId, l))
    return id
  }
  /** 消している途中の Agent には、Run も Shell も Request も始めない。印を付ける側の確認と同じ同期の区間で呼ぶ */
  const refuseDeleting = (agentId: string | undefined) => {
    if (agentId !== undefined && db.isDeleting(agentId))
      throw new Error('the Agent is being deleted and accepts nothing')
  }
  const startRun = (sessionId: string, now = clock.currentTimeMillisUnsafe()) => {
    refuseDeleting(db.agentOfSession(sessionId))
    const pending = db.pendingMessages(sessionId)
    if (pending.length === 0)
      throw new Error(`session ${sessionId} has no message to start a run for`)
    const id = newId()
    const sent = pending.map((m) => m.id)
    // Agent Sandbox を作る前に書くので、落ちた Host が残したコンテナには必ず Run の記録がある
    db.beginRun({ runId: id, sessionId, sent, now })
    return makeLive(id, sessionId, 'accepting', 'user', pending, sent)
  }
  const startOccurrenceRun = (ids: OccurrenceIds, input: string) =>
    makeLive(
      ids.runId,
      ids.sessionId,
      'prompted',
      'occurrence',
      [{ id: ids.requestId, text: input }],
      [ids.requestId],
    )
  const operations: SessionRunOperations = {
    listRuns: Effect.sync(() => db.runs().map(toRun)),

    getRun: (id) => {
      const run = db.run(id)
      return run ? Effect.succeed(toRun(run)) : Effect.fail(new RunNotFound({ id }))
    },

    // fiber は Agent Sandbox と Credential Gateway を消し、記録を書き終えてから終わるので、返す Run は片付けの後のもの
    cancelRun: (id) =>
      Effect.gen(function* () {
        const l = live.get(id)
        if (l !== undefined) {
          cancelled.add(id)
          yield* stop(id, l)
        }
        const run = db.run(id)
        return run ? toRun(run) : yield* new RunNotFound({ id })
      }),

    listSessions: (agent) =>
      Effect.map(agent === undefined ? Effect.succeed(undefined) : agentIdOf(db, agent), (id) =>
        db.sessions(id).flatMap((s) => sessionOf(s.id) ?? []),
      ),

    getSession: (id) =>
      Effect.gen(function* () {
        const session = yield* findSession(id)
        // 動いている Run のコンテナは古くない
        const staleSandbox =
          session.runningRunId !== undefined
            ? false
            : yield* sandbox.leftovers.pipe(
                Effect.map((ids) => ids.includes(id)),
                Effect.orElseSucceed(() => true),
              )
        return {
          session,
          messages: db.messagesOfSession(id).map(toMessage),
          runs: db.runsOfSession(id).map(toRun),
          staleSandbox,
        }
      }),

    removeSession: (id) =>
      Effect.gen(function* () {
        yield* claim(
          id,
          { _tag: 'removing' },
          Effect.sync(() => {
            prepareRemoval(home)
            db.deleteSession(id)
          }).pipe(
            Effect.andThen(Effect.promise(() => removeSessionDir(home, id))),
            Effect.ensuring(release(id)),
          ),
        )
        yield* Effect.logInfo(`session ${id} removed`)
      }),

    sendMessage: ({ text, sessionId: requested, agent }) =>
      Effect.gen(function* () {
        if (requested !== undefined && agent !== undefined)
          return yield* new MessageRejected({
            message: 'a Session decides its Agent; give the Session or the Agent, not both',
          })
        const newSessionAgentId = requested === undefined ? yield* agentIdOf(db, agent) : undefined
        // Grant の無い理由より先に、消している途中だと伝える
        yield* Effect.try({
          try: () =>
            refuseDeleting(requested === undefined ? undefined : db.agentOfSession(requested)),
          catch: (e) => new MessageRejected({ message: messageOf(e) }),
        })
        // 準備で必ず失敗する Message を受け付けないよう、保存の前にも同じ確認をする
        yield* precheck(
          newSessionAgentId ??
            (requested === undefined ? undefined : db.agentOfSession(requested)) ??
            db.defaultAgentId(),
        ).pipe(Effect.mapError((e) => new MessageRejected({ message: e.message })))
        const id = crypto.randomUUID()
        /** 保存と Run の始動は、1 つの同期の区間で行う。Message が 2 つの Run に渡らない */
        const begin = (sessionId: string, agentId: string | undefined) =>
          Effect.try({
            try: () => {
              refuseDeleting(agentId ?? db.agentOfSession(sessionId))
              const now = clock.currentTimeMillisUnsafe()
              db.acceptMessage({ sessionId, newSessionAgentId: agentId, id, text, now })
              // 保存した Message を断ると、利用者が送り直して 2 つになる。待ちのまま受け付け、次の Message の Run に処理させる
              try {
                return startRun(sessionId, now)
              } catch (error) {
                busy.delete(sessionId)
                return { error }
              }
            },
            catch: (e) => new MessageRejected({ message: messageOf(e) }),
          }).pipe(
            Effect.flatMap((begun) =>
              typeof begun === 'string'
                ? started(begun)
                : Effect.logWarning(`could not start a run for session ${sessionId}`, begun.error),
            ),
          )
        const dispatch = (
          sessionId: string,
        ): Effect.Effect<void, MessageRejected | SessionNotFound | SessionBusy> =>
          Effect.suspend(() => {
            if (sessionOf(sessionId) === undefined)
              return Effect.fail(new SessionNotFound({ id: sessionId }))
            const held = busy.get(sessionId)
            if (held === undefined)
              return claim(sessionId, { _tag: 'staleSandbox' }, begin(sessionId, undefined))
            const check = checks.get(sessionId)
            if (check !== undefined)
              return Deferred.await(check).pipe(Effect.andThen(dispatch(sessionId)))
            if (held._tag !== 'running')
              return Effect.fail(new SessionBusy({ id: sessionId, reason: held }))
            // 保存と振り分けを 1 つの同期の区間で行うので、渡した Message が締め切りと行き違わない
            const l = live.get(held.runId)!
            const accepting = l.phase === 'accepting' && l.agent.reading()
            try {
              db.acceptMessage({
                sessionId,
                newSessionAgentId: undefined,
                id,
                text,
                now: clock.currentTimeMillisUnsafe(),
                runId: accepting ? held.runId : undefined,
              })
            } catch (e) {
              return Effect.fail(new MessageRejected({ message: messageOf(e) }))
            }
            if (accepting) {
              l.sent.add(id)
              l.agent.send({ id, text })
            } else nextRun.add(sessionId)
            return Effect.void
          })
        if (requested === undefined) yield* begin(crypto.randomUUID(), newSessionAgentId)
        else yield* dispatch(requested)
        return toRequest(db.request(id)!)
      }),

    openShell: ({ sessionId, agent, columns, rows, output }) => {
      const closing = Deferred.makeUnsafe<void>()
      return Effect.gen(function* () {
        if (hostStopping) return yield* new ShellRejected({ message: 'the Host is stopping' })
        const agentId =
          sessionId === undefined ? yield* agentIdOf(db, agent) : db.agentOfSession(sessionId)
        if (agentId === undefined) return yield* new SessionNotFound({ id: sessionId! })
        if (sessionId !== undefined && agent !== undefined && db.agentIdOf(agent) !== agentId)
          return yield* new ShellRejected({
            message: `session ${sessionId} does not belong to Agent ${agent}; a Session decides its Agent`,
          })
        if (db.isDeleting(agentId))
          return yield* new ShellRejected({
            message: 'the Agent is being deleted and accepts nothing',
          })
        // Grant を読むことと、取り消しの対象への登録は、取り消しが割り込めない 1 つの同期の区間で行う
        const enrolled = revocations.enroll(
          agentId,
          () => Deferred.doneUnsafe(closing, Effect.void),
          () => readGrants(agentId),
        )
        const opened = Deferred.makeUnsafe<
          Pick<ShellProcess, 'write' | 'resize'>,
          SessionNotFound | SessionBusy | ShellRejected
        >()
        const ended = Deferred.makeUnsafe<number | undefined>()
        // 接続の fiber が先に消えても片付けが最後まで走るよう、Kurumi の Scope の fiber で動かす
        fork(
          `shell-${newId()}`,
          Effect.gen(function* () {
            const code = yield* Effect.scoped(
              Effect.gen(function* () {
                yield* holdShell(sessionId)
                const { credentials, deniedHosts, codemodeConfig } = yield* enrolled.grants.pipe(
                  Effect.flatMap(shellSettings),
                  Effect.mapError(rejected),
                )
                const process = yield* sandbox
                  .shell({
                    sessionId,
                    agentId,
                    credentials,
                    deniedHosts,
                    codemodeConfig,
                    revoked: enrolled.signal,
                    columns,
                    rows,
                    output,
                    log: (event) =>
                      Effect.runSync(
                        Effect.logInfo('shell gateway').pipe(Effect.annotateLogs(event)),
                      ),
                  })
                  .pipe(Effect.mapError(rejected))
                Deferred.doneUnsafe(opened, Effect.succeed(process))
                return yield* Effect.raceFirst(
                  process.exited,
                  Deferred.await(closing).pipe(Effect.as(undefined)),
                )
              }),
            ).pipe(
              Effect.catch((e) =>
                Effect.sync(() => Deferred.doneUnsafe(opened, Effect.fail(e))).pipe(
                  Effect.as(undefined),
                ),
              ),
            )
            Deferred.doneUnsafe(ended, Effect.succeed(code))
          }).pipe(
            Effect.onExit(() =>
              Effect.sync(() => {
                enrolled.leave()
                Deferred.doneUnsafe(
                  opened,
                  Effect.fail(new ShellRejected({ message: 'the Host stopped' })),
                )
                Deferred.doneUnsafe(ended, Effect.succeed(undefined))
              }),
            ),
          ),
        )
        const process = yield* Deferred.await(opened)
        yield* Effect.logInfo(
          `shell opened${sessionId === undefined ? '' : ` in session ${sessionId}`}`,
        )
        return {
          ...process,
          exited: Deferred.await(ended),
          close: Effect.sync(() => Deferred.doneUnsafe(closing, Effect.void)).pipe(
            Effect.andThen(Deferred.await(ended)),
            Effect.asVoid,
          ),
        }
      }).pipe(
        // 準備の途中で接続が切れても、Kurumi の Scope の fiber が閉じる合図を受け取れるようにする
        Effect.onInterrupt(() => Effect.sync(() => Deferred.doneUnsafe(closing, Effect.void))),
      )
    },

    sendRemark: ({ runId, sessionId }, text) =>
      Effect.try({
        try: () =>
          db.recordRemark({ runId, sessionId, text, now: clock.currentTimeMillisUnsafe() }),
        catch: (e) => new RemarkNotRecorded({ message: messageOf(e) }),
      }),

    getRequest: (id) =>
      Effect.suspend(() => {
        const request = db.request(id)
        return request
          ? Effect.succeed(toRequest(request))
          : Effect.fail(new RequestNotFound({ id }))
      }),
  }
  const sandboxes = Effect.gen(function* () {
    // 動いている Run の Session のコンテナは、その Run のもの
    const leftoverSandboxes = yield* sandbox.leftovers.pipe(
      Effect.map((ids) => ids.filter((id) => busy.get(id)?._tag !== 'running').length),
      Effect.orElseSucceed(() => 'unknown' as const),
    )
    return { runningRuns: live.size, leftoverSandboxes }
  })
  return { operations, startOccurrenceRun, hostStopping: () => hostStopping, sandboxes }
})
