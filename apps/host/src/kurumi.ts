import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { type Inbox, makeInbox, userMessage } from '@kurumi/agent/agent'
import { ensureImage, readActions } from '@kurumi/agent/image'
import {
  labeledContainers,
  labelValues,
  removeLabeled,
  removeLabeledContainers,
} from '@kurumi/agent/sandbox'
import { type PluginBinding, templates } from '@kurumi/connections/model'
import { ConnectionError, openConnections } from '@kurumi/connections/store'
import {
  type Action,
  ActionsUnavailable,
  type Connection,
  ConnectionNotFound,
  ConnectionRejected,
  type HostStatus,
  type Message,
  MessageNotFound,
  MessageRejected,
  type MessageStatus,
  type Run,
  RunNotFound,
  type RunStatus,
  type Schedule,
  type ScheduleDetail,
  ScheduleNotFound,
  ScheduleRejected,
  type ScheduleRuleInput,
  type Session,
  SessionBusy,
  type SessionDetail,
  SessionNotFound,
  type Template,
} from '@kurumi/host-api'
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  Latch,
  Layer,
  Option,
  Semaphore,
} from 'effect'

import { writeCodemodeFiles } from './codemode.ts'
import { type OccurrenceIds, openKurumiDb, type StoredMessage, type StoredSchedule } from './db.ts'
import { readDeniedHosts } from './denied-hosts.ts'
import { dockerLabel, executeRun, RunSetupError, sessionLabel, sessionLabelKey } from './run.ts'
import { defaultMaxLatenessMs, hostTimeZone, nextTimes, validateRule } from './schedule-rule.ts'
import { makeFailureLog, occurrenceInput } from './scheduler.ts'
import {
  newId,
  prepareRemoval,
  projectsDir,
  recover,
  removeSessionDir,
  startOf,
  unreadOf,
} from './sessions.ts'

const modelApi = 'api.anthropic.com:443'

const stopTimeout = Duration.seconds(5)

/** Schedule の登録・変更・再開で起きなくても、時計の飛びや取りこぼしを拾うために、これより長くは寝ない */
const maxSleep = Duration.toMillis(Duration.minutes(1))

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const reasonOf = (cause: Cause.Cause<unknown>) => {
  const e = Cause.squash(cause)
  return e instanceof RunSetupError ? e.message : Cause.pretty(cause)
}

type FinishedStatus = Exclude<RunStatus, { readonly _tag: 'running' }>

const started = (id: string) => Effect.logInfo(`run ${id} started`)

const sandboxLabels = (home: string, id: string) => [dockerLabel(home), sessionLabel(id)]

type Live = {
  readonly sessionId: string
  /** `prompted` は、依頼の文だけを渡した Occurrence の Run が最初の result を受ける前。Message は引き受けない */
  phase: 'prompted' | 'accepting' | 'closing' | 'stopping' | 'failing'
  spawned: boolean
  sandboxGone: boolean
  interrupt: (() => Promise<boolean>) | undefined
  readonly sent: Set<string>
  readonly input: Inbox
  events: Run['events']
  toolCalls: Run['toolCalls']
  uuid?: string
}

/** 応答には Plugin の名前だけを出す。秘密を入れる欄の名前は Host の中に留める */
const withPluginName = <T extends { readonly plugin?: PluginBinding }>({ plugin, ...rest }: T) =>
  plugin === undefined ? rest : { ...rest, plugin: plugin.name }

const nextTimesShown = 3

const toSchedule = (s: StoredSchedule, now: number): Schedule => {
  const ended = s.rule.kind === 'once' && (Date.parse(s.rule.at) <= s.since || s.occurred)
  const status = s.paused ? 'paused' : ended ? 'ended' : 'active'
  return {
    id: s.id,
    name: s.name,
    prompt: s.prompt,
    rule: s.rule,
    maxLatenessMs: s.maxLatenessMs,
    status,
    next: status === 'active' ? nextTimes(s.rule, now, nextTimesShown) : [],
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  }
}

const checkedLateness = (ms: number) =>
  Number.isInteger(ms) && ms > 0
    ? Effect.succeed(ms)
    : Effect.fail(
        new ScheduleRejected({
          message: 'the maximum lateness must be a positive integer of milliseconds',
        }),
      )

const checkedRule = (input: ScheduleRuleInput, now: number) => {
  const checked = validateRule(input, now, hostTimeZone())
  return checked.ok
    ? Effect.succeed(checked.rule)
    : Effect.fail(new ScheduleRejected({ message: checked.reason }))
}

/** Host の唯一のユースケースの入口。HTTP にも CLI にも依存しない */
export class Kurumi extends Context.Service<
  Kurumi,
  {
    readonly status: Effect.Effect<HostStatus>
    readonly listConnections: Effect.Effect<readonly Connection[]>
    readonly listTemplates: Effect.Effect<readonly Template[]>
    readonly listActions: Effect.Effect<readonly Action[], ActionsUnavailable>
    readonly addConnection: (input: {
      readonly template: string
      readonly name?: string | undefined
      readonly secret: string
    }) => Effect.Effect<Connection, ConnectionRejected>
    readonly setConnectionEnabled: (
      name: string,
      enabled: boolean,
    ) => Effect.Effect<Connection, ConnectionNotFound>
    readonly removeConnection: (name: string) => Effect.Effect<void, ConnectionNotFound>
    readonly listRuns: Effect.Effect<readonly Run[]>
    readonly getRun: (id: string) => Effect.Effect<Run, RunNotFound>
    readonly cancelRun: (id: string) => Effect.Effect<Run, RunNotFound>
    readonly sendMessage: (input: {
      readonly text: string
      readonly sessionId?: string | undefined
    }) => Effect.Effect<Message, MessageRejected | SessionNotFound | SessionBusy>
    readonly getMessage: (id: string) => Effect.Effect<Message, MessageNotFound>
    readonly listSessions: Effect.Effect<readonly Session[]>
    readonly getSession: (id: string) => Effect.Effect<SessionDetail, SessionNotFound>
    readonly removeSession: (id: string) => Effect.Effect<void, SessionNotFound | SessionBusy>
    readonly listSchedules: Effect.Effect<readonly Schedule[]>
    readonly addSchedule: (input: {
      readonly name: string
      readonly prompt: string
      readonly rule: ScheduleRuleInput
      readonly maxLatenessMs?: number | undefined
    }) => Effect.Effect<Schedule, ScheduleRejected>
    readonly getSchedule: (id: string) => Effect.Effect<ScheduleDetail, ScheduleNotFound>
    readonly setSchedule: (
      id: string,
      patch: {
        readonly name?: string | undefined
        readonly prompt?: string | undefined
        readonly rule?: ScheduleRuleInput | undefined
        readonly maxLatenessMs?: number | undefined
      },
    ) => Effect.Effect<Schedule, ScheduleRejected | ScheduleNotFound>
    readonly pauseSchedule: (id: string) => Effect.Effect<Schedule, ScheduleNotFound>
    readonly resumeSchedule: (id: string) => Effect.Effect<Schedule, ScheduleNotFound>
    readonly removeSchedule: (id: string) => Effect.Effect<void, ScheduleNotFound>
  }
>()('kurumi/host/Kurumi') {
  static readonly layer = (home: string, deniedHostsFile: string) =>
    Layer.effect(
      Kurumi,
      Effect.gen(function* () {
        const leftoversGone = yield* Effect.tryPromise(() => removeLabeled(dockerLabel(home))).pipe(
          Effect.as(true),
          Effect.catch((e) =>
            Effect.logWarning('could not remove leftover runs', e).pipe(Effect.as(false)),
          ),
        )
        const db = yield* Effect.acquireRelease(
          Effect.sync(() => openKurumiDb(home)),
          (d) => Effect.sync(d.close),
        )
        yield* Effect.promise(() => recover(home, db.sessionIds()))
        const unreadByRun = yield* Effect.promise(() =>
          leftoversGone
            ? Promise.all(
                db
                  .runningRuns()
                  .map((r) =>
                    unreadOf(projectsDir(home, r.sessionId), r.sessionId, db.pendingAmong(r.sent)),
                  ),
              )
            : Promise.resolve([]),
        )
        yield* Effect.sync(() =>
          db.interruptRunning(new Set(unreadByRun.flatMap((ids) => [...ids]))),
        )
        const store = yield* Effect.acquireRelease(
          Effect.sync(() => openConnections(home)),
          (s) => Effect.sync(s.close),
        )
        // Action の案内と Codemode の設定は Kurumi Home に 1 組で、書き手はこの処理だけ。直列にして、並行の変更の古い読みが新しい読みを上書きしないようにする
        const syncLock = yield* Semaphore.make(1)
        // `changes` は DB の変更の回数、`written` はファイルに映した回数。起動のときは必ず書く
        let changes = 1
        let written = 0
        const syncFiles = Effect.gen(function* () {
          const seen = changes
          if (written === seen) return
          const enabled = store.list().filter((c) => c.enabled)
          const actions = enabled.some((c) => c.plugin !== undefined)
            ? yield* Effect.tryPromise({
                try: async () => readActions(await ensureImage()),
                catch: (e) => new RunSetupError(`the Action list is unavailable: ${messageOf(e)}`),
              })
            : []
          yield* Effect.try({
            try: () => writeCodemodeFiles(home, enabled, actions),
            catch: (e) =>
              new RunSetupError(
                `could not write the Action rule and the Codemode config: ${messageOf(e)}`,
              ),
          })
          written = seen
        }).pipe(syncLock.withPermits(1))
        /** 失敗しても DB が正本で、次の Run の開始で作り直す */
        const changed = Effect.sync(() => changes++).pipe(
          Effect.andThen(syncFiles),
          Effect.catch((e) =>
            Effect.logWarning('could not update the Action rule and the Codemode config', e),
          ),
        )
        // Docker が上がっていなくても Host API は起きる
        yield* syncFiles.pipe(
          Effect.catch((e) =>
            Effect.logWarning('could not write the Action rule and the Codemode config', e),
          ),
          Effect.forkScoped,
        )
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
        const startedAt = Date.now()
        const toRun = (r: Run): Run => {
          const l = live.get(r.id)
          return l === undefined ? r : { ...r, events: l.events, toolCalls: l.toolCalls }
        }
        const waiting = (m: Pick<Message, 'id' | 'sessionId'>): MessageStatus => {
          const held = busy.get(m.sessionId)
          return held?._tag === 'running' && live.get(held.runId)?.sent.has(m.id)
            ? { _tag: 'delivered', runId: held.runId }
            : { _tag: 'pending', scheduled: held !== undefined || nextRun.has(m.sessionId) }
        }
        const toMessage = ({ outcome, ...m }: StoredMessage): Message => ({
          ...m,
          status: outcome ?? waiting(m),
        })
        // 準備で必ず失敗する Message を受け付けないよう、保存の前にも同じ確認をする
        const settings = Effect.try({
          try: () => {
            const credentials = store.credentials()
            const deniedHosts = readDeniedHosts(deniedHostsFile)
            if (!credentials.has(modelApi))
              throw new RunSetupError(`enable a connection for ${modelApi} (e.g. anthropic)`)
            return { credentials, deniedHosts }
          },
          catch: (e) => new RunSetupError(messageOf(e)),
        })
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
        const findSchedule = (id: string): Effect.Effect<StoredSchedule, ScheduleNotFound> => {
          const stored = db.schedule(id)
          return stored ? Effect.succeed(stored) : Effect.fail(new ScheduleNotFound({ id }))
        }
        const savedSchedule = (id: string, now: number) => toSchedule(db.schedule(id)!, now)
        const release = (id: string) => Effect.sync(() => busy.delete(id))
        /** 失敗と中断では排他を外し、成功した `use` が排他を外す役目を引き継ぐ */
        const claim = <A, E>(id: string, reason: SessionBusy['reason'], use: Effect.Effect<A, E>) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              // 排他を取るのと同じ同期の区間で確かめ、消し終えた Session に書かない
              yield* findSession(id)
              const held = busy.get(id)
              if (held) return yield* new SessionBusy({ id, reason: held })
              busy.set(id, reason)
              const check = Deferred.makeUnsafe<void, SessionBusy>()
              if (reason._tag === 'staleSandbox') checks.set(id, check)
              return yield* restore(
                Effect.tryPromise(() => removeLabeledContainers(sandboxLabels(home, id))).pipe(
                  Effect.tapError((e) =>
                    Effect.logWarning(
                      `could not confirm the old agent sandbox of ${id} is gone`,
                      e,
                    ),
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
            }),
          )
        const answer = (l: Live, runId: string, result: SDKResultMessage) => {
          // 停止で中断された result は、Agent の答えではない
          if (l.phase === 'stopping' && result.subtype === 'error_during_execution') return
          const ok = result.subtype === 'success' && !result.is_error
          db.recordReply({
            runId,
            createdAt: Date.now(),
            ok,
            error: ok
              ? undefined
              : result.subtype === 'success'
                ? (result.terminal_reason ?? 'error')
                : result.subtype,
            text: result.subtype === 'success' ? result.result : result.errors.join('\n'),
            answered:
              result.user_message_uuids ??
              (result.user_message_uuid === undefined ? [] : [result.user_message_uuid]),
          })
          // 渡した Message に返事が無ければ、それも Session の待ちの Message に数える
          if (
            l.phase === 'prompted' ||
            (l.phase === 'accepting' && db.pendingMessages(l.sessionId).length === 0)
          ) {
            l.phase = 'closing'
            l.input.end()
          }
        }
        const stopAccepting = (l: Live) => {
          if (l.phase === 'accepting' || l.phase === 'prompted') l.phase = 'failing'
        }
        const unreadOfRun = (l: Live) => {
          const ids = db.pendingAmong([...l.sent])
          if (!l.spawned) return Promise.resolve(new Set(ids))
          if (!l.sandboxGone) return Promise.resolve(new Set<string>())
          return unreadOf(projectsDir(home, l.sessionId), l.sessionId, ids)
        }
        const finish =
          (id: string, sessionId: string, l: Live) => (exit: Exit.Exit<unknown, unknown>) => {
            stopAccepting(l)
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
            return Effect.tryPromise(() => unreadOfRun(l)).pipe(
              Effect.flatMap((unread) =>
                Effect.try(() =>
                  db.finishRun({
                    runId: id,
                    status,
                    finishedAt: Date.now(),
                    // 止めたコンテナは、流した発言を会話記録に書き終えていないことがあるので、前の Run の uuid で始め方を決めさせる
                    lastUuid: status._tag === 'interrupted' ? null : (l.uuid ?? null),
                    detail: { events: l.events, toolCalls: l.toolCalls },
                    unread,
                  }),
                ),
              ),
              Effect.catch((e) => Effect.logWarning(`could not record run ${id}`, e)),
              Effect.andThen(
                Effect.sync(() => {
                  l.input.end()
                  live.delete(id)
                  busy.delete(sessionId)
                  return nextRun.delete(sessionId) && !hostStopping
                }),
              ),
              Effect.tap(() => Effect.logInfo(`run ${id} ${status._tag}`)),
              Effect.flatMap((again) =>
                again
                  ? claim(
                      sessionId,
                      { _tag: 'staleSandbox' },
                      Effect.try(() => startRun(sessionId)).pipe(Effect.tap(started)),
                    ).pipe(
                      Effect.catch((e) =>
                        Effect.logWarning(
                          `could not start the next run of session ${sessionId}`,
                          e,
                        ),
                      ),
                    )
                  : Effect.void,
              ),
            )
          }
        const runFiber = (id: string, sessionId: string, l: Live) =>
          Effect.gen(function* () {
            const { credentials, deniedHosts } = yield* settings
            const projects = projectsDir(home, sessionId)
            const start = yield* Effect.promise(() =>
              startOf(projects, sessionId, db.latestUuid(sessionId)),
            ).pipe(
              Effect.flatMap((s) =>
                s === undefined
                  ? Effect.fail(
                      new RunSetupError(
                        `the conversation transcript is lost, so the agent would not know the earlier conversation of session ${sessionId}`,
                      ),
                    )
                  : Effect.succeed(s),
              ),
            )
            yield* syncFiles
            yield* executeRun({
              home,
              id,
              sessionId,
              inbox: l.input,
              projectsDir: projects,
              start,
              credentials,
              deniedHosts,
              onEvent: (e) => {
                l.events = [...l.events, e]
              },
              onToolCalls: (f) => {
                l.toolCalls = f(l.toolCalls)
              },
              onUuid: (uuid) => {
                l.uuid = uuid
              },
              onResult: (result) => answer(l, id, result),
              onSpawn: () => {
                l.spawned = true
              },
              onAgentEnd: () => stopAccepting(l),
              onSandboxGone: () => {
                l.sandboxGone = true
              },
              onInterrupt: (interrupt) => {
                l.interrupt = interrupt
              },
            })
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
            const interrupted = yield* Effect.tryPromise(
              () => l.interrupt?.() ?? Promise.resolve(false),
            ).pipe(Effect.orElseSucceed(() => false))
            if (!interrupted) return false
            l.input.end()
            const fiber = FiberMap.getUnsafe(fibers, id)
            if (Option.isSome(fiber)) yield* Fiber.await(fiber.value)
            return true
          }).pipe(Effect.timeoutOption(stopTimeout), Effect.map(Option.getOrElse(() => false)))
          if (!ended) yield* FiberMap.remove(fibers, id)
        })
        const makeLive = (
          sessionId: string,
          phase: Live['phase'],
          sent: Iterable<string>,
        ): Live => ({
          sessionId,
          phase,
          spawned: false,
          sandboxGone: false,
          interrupt: undefined,
          sent: new Set(sent),
          input: makeInbox(),
          events: [],
          toolCalls: [],
        })
        const startRun = (sessionId: string, now = Date.now()) => {
          const pending = db.pendingMessages(sessionId)
          if (pending.length === 0)
            throw new Error(`session ${sessionId} has no message to start a run for`)
          const id = newId()
          const l = makeLive(
            sessionId,
            'accepting',
            pending.map((m) => m.id),
          )
          // Agent Sandbox を作る前に書くので、落ちた Host が残したコンテナには必ず Run の記録がある
          db.beginRun({ runId: id, sessionId, sent: [...l.sent], now })
          for (const m of pending) l.input.push(userMessage(m.id, m.text))
          live.set(id, l)
          busy.set(sessionId, { _tag: 'running', runId: id })
          fork(id, runFiber(id, sessionId, l))
          return id
        }
        /** 新しい Session の排他は、記録を書いたのと同じ同期の区間で取る。Agent Sandbox の確認は要らない */
        const startOccurrenceRun = (s: StoredSchedule, scheduledAt: number, ids: OccurrenceIds) => {
          const l = makeLive(ids.sessionId, 'prompted', [])
          l.input.push(
            userMessage(ids.occurrenceId, occurrenceInput(s, scheduledAt, hostTimeZone())),
          )
          live.set(ids.runId, l)
          busy.set(ids.sessionId, { _tag: 'running', runId: ids.runId })
          fork(ids.runId, runFiber(ids.runId, ids.sessionId, l))
          return ids.runId
        }
        // 登録・変更・再開の合図。掃引の前に閉じるので、掃引の最中の合図も取りこぼさない
        const wake = Latch.makeUnsafe(false)
        const poke = Effect.sync(() => void wake.openUnsafe())
        const failures = makeFailureLog()
        const reportFailure = (key: string, message: string) =>
          failures.shouldReport(key, message)
            ? Effect.logWarning(`could not process schedule ${key}: ${message}`)
            : Effect.void
        /** 1 つの Schedule の失敗は、ほかの Schedule の処理を止めない */
        const sweep = (id: string) =>
          Effect.try({
            try: () => {
              if (hostStopping) return undefined
              const ids: OccurrenceIds = {
                occurrenceId: crypto.randomUUID(),
                sessionId: crypto.randomUUID(),
                runId: newId(),
              }
              const swept = db.sweepSchedule(id, Date.now(), ids)
              return swept?.decision._tag === 'start'
                ? startOccurrenceRun(swept.schedule, swept.decision.scheduledAt, ids)
                : undefined
            },
            catch: messageOf,
          }).pipe(
            Effect.tap(() => Effect.sync(() => failures.succeeded(id))),
            Effect.flatMap((runId) => (runId === undefined ? Effect.void : started(runId))),
            Effect.catch((message) => reportFailure(id, message)),
          )
        /** 次に起きるまでの時間 */
        const tick = Effect.gen(function* () {
          wake.closeUnsafe()
          const listed = yield* Effect.try({ try: () => db.schedules(), catch: messageOf })
          for (const s of listed) yield* sweep(s.id)
          yield* Effect.sync(() => failures.succeeded('*'))
          const now = Date.now()
          return Math.max(
            1,
            Math.min(
              maxSleep,
              ...listed.flatMap((s) => toSchedule(s, now).next.slice(0, 1)).map((t) => t - now),
            ),
          )
        }).pipe(
          Effect.catchCause((cause) =>
            reportFailure('*', reasonOf(cause)).pipe(Effect.as(maxSleep)),
          ),
        )
        yield* tick.pipe(
          Effect.flatMap((ms) => Effect.race(Effect.sleep(Duration.millis(ms)), wake.await)),
          Effect.forever,
          Effect.forkScoped,
        )
        return Kurumi.of({
          status: Effect.gen(function* () {
            // 動いている Run の Session のコンテナは、その Run のもの
            const leftoverSandboxes = yield* Effect.tryPromise(() =>
              labelValues([dockerLabel(home)], sessionLabelKey),
            ).pipe(
              Effect.map((ids) => ids.filter((id) => busy.get(id)?._tag !== 'running').length),
              Effect.orElseSucceed(() => 'unknown' as const),
            )
            return {
              startedAt,
              home,
              pid: process.pid,
              runningRuns: live.size,
              leftoverSandboxes,
            }
          }),
          listConnections: Effect.sync(() => store.list().map(withPluginName)),

          listTemplates: Effect.succeed(
            Object.entries(templates).map(([name, t]) => ({ name, ...withPluginName(t) })),
          ),

          listActions: Effect.tryPromise({
            try: async () => {
              const plugins = new Set(
                Object.values(templates).flatMap((t) => (t.plugin ? [t.plugin.name] : [])),
              )
              return (await readActions(await ensureImage())).filter((a) => plugins.has(a.plugin))
            },
            catch: (e) => new ActionsUnavailable({ message: messageOf(e) }),
          }),

          addConnection: ({ template, name, secret }) =>
            Effect.try({
              try: () => {
                const t = Object.hasOwn(templates, template) ? templates[template] : undefined
                if (!t) throw new ConnectionError(`unknown template: ${template}`)
                // 秘密は Credential Gateway がヘッダーに入れ、制御文字があると要求の処理の中で throw する
                if (!/^[\x21-\x7e]+$/.test(secret))
                  throw new ConnectionError('the secret must be printable ASCII without spaces')
                if (!secret.startsWith(t.secretPrefix))
                  throw new ConnectionError(
                    `the secret for ${template} must start with ${t.secretPrefix}`,
                  )
                store.add(name ?? template, t.destinations, secret, t.plugin)
                return withPluginName({
                  name: name ?? template,
                  destinations: t.destinations,
                  enabled: true,
                  ...(t.plugin ? { plugin: t.plugin } : {}),
                })
              },
              catch: (e) => new ConnectionRejected({ message: messageOf(e) }),
            }).pipe(Effect.tap(() => changed)),

          setConnectionEnabled: (name, enabled) =>
            Effect.try({
              try: () => {
                store.setEnabled(name, enabled)
                return withPluginName(store.list().find((c) => c.name === name)!)
              },
              catch: () => new ConnectionNotFound({ name }),
            }).pipe(Effect.tap(() => changed)),

          removeConnection: (name) =>
            Effect.try({
              try: () => store.remove(name),
              catch: () => new ConnectionNotFound({ name }),
            }).pipe(Effect.andThen(changed)),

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

          listSessions: Effect.sync(() => db.sessions().flatMap((s) => sessionOf(s.id) ?? [])),

          getSession: (id) =>
            Effect.gen(function* () {
              const session = yield* findSession(id)
              // 動いている Run のコンテナは古くない
              const staleSandbox =
                session.runningRunId !== undefined
                  ? false
                  : yield* Effect.tryPromise(() => labeledContainers(sandboxLabels(home, id))).pipe(
                      Effect.map((ids) => ids.length > 0),
                      Effect.orElseSucceed(() => true),
                    )
              const occurrence = db.occurrenceOfSession(id)
              return {
                session,
                ...(occurrence === undefined ? {} : { occurrence }),
                messages: db.messagesOfSession(id).map(toMessage),
                replies: db.repliesOfSession(id),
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

          listSchedules: Effect.sync(() => {
            const now = Date.now()
            return db.schedules().map((s) => toSchedule(s, now))
          }),

          addSchedule: ({ name, prompt, rule: input, maxLatenessMs }) =>
            Effect.gen(function* () {
              const now = Date.now()
              const rule = yield* checkedRule(input, now)
              const lateness = yield* checkedLateness(maxLatenessMs ?? defaultMaxLatenessMs(rule))
              const id = newId()
              db.insertSchedule({
                id,
                name,
                prompt,
                rule,
                maxLatenessMs: lateness,
                paused: false,
                since: now,
                createdAt: now,
                updatedAt: now,
              })
              yield* poke
              return savedSchedule(id, now)
            }),

          getSchedule: (id) =>
            findSchedule(id).pipe(
              Effect.map((s) => ({
                schedule: toSchedule(s, Date.now()),
                occurrences: db.occurrencesOf(id),
              })),
            ),

          setSchedule: (id, patch) =>
            Effect.gen(function* () {
              const current = yield* findSchedule(id)
              const now = Date.now()
              const rule =
                patch.rule === undefined ? current.rule : yield* checkedRule(patch.rule, now)
              const maxLatenessMs =
                patch.maxLatenessMs === undefined
                  ? current.maxLatenessMs
                  : yield* checkedLateness(patch.maxLatenessMs)
              db.updateSchedule({
                id,
                name: patch.name ?? current.name,
                prompt: patch.prompt ?? current.prompt,
                rule,
                maxLatenessMs,
                paused: current.paused,
                since: JSON.stringify(rule) === JSON.stringify(current.rule) ? current.since : now,
                updatedAt: now,
              })
              yield* poke
              return savedSchedule(id, now)
            }),

          pauseSchedule: (id) =>
            Effect.gen(function* () {
              const current = yield* findSchedule(id)
              const now = Date.now()
              if (!current.paused) db.updateSchedule({ ...current, paused: true, updatedAt: now })
              return savedSchedule(id, now)
            }),

          resumeSchedule: (id) =>
            Effect.gen(function* () {
              const current = yield* findSchedule(id)
              const now = Date.now()
              if (current.paused)
                db.updateSchedule({ ...current, paused: false, since: now, updatedAt: now })
              yield* poke
              return savedSchedule(id, now)
            }),

          removeSchedule: (id) =>
            Effect.suspend(() =>
              db.deleteSchedule(id).changes === 1
                ? Effect.void
                : Effect.fail(new ScheduleNotFound({ id })),
            ),

          sendMessage: ({ text, sessionId: requested }) =>
            Effect.gen(function* () {
              yield* settings.pipe(
                Effect.mapError((e) => new MessageRejected({ message: e.message })),
              )
              const id = crypto.randomUUID()
              /** 保存と Run の始動は、1 つの同期の区間で行う。Message が 2 つの Run に渡らない */
              const begin = (sessionId: string, newSession: boolean) =>
                Effect.try({
                  try: () => {
                    const now = Date.now()
                    db.acceptMessage({ sessionId, newSession, id, text, now })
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
                      : Effect.logWarning(
                          `could not start a run for session ${sessionId}`,
                          begun.error,
                        ),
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
                    return claim(sessionId, { _tag: 'staleSandbox' }, begin(sessionId, false))
                  const check = checks.get(sessionId)
                  if (check !== undefined)
                    return Deferred.await(check).pipe(Effect.andThen(dispatch(sessionId)))
                  if (held._tag !== 'running')
                    return Effect.fail(new SessionBusy({ id: sessionId, reason: held }))
                  // 保存と振り分けを 1 つの同期の区間で行うので、渡した Message が締め切りと行き違わない
                  const l = live.get(held.runId)!
                  const accepting = l.phase === 'accepting'
                  try {
                    db.acceptMessage({
                      sessionId,
                      newSession: false,
                      id,
                      text,
                      now: Date.now(),
                      runId: accepting ? held.runId : undefined,
                    })
                  } catch (e) {
                    return Effect.fail(new MessageRejected({ message: messageOf(e) }))
                  }
                  if (accepting) {
                    l.sent.add(id)
                    l.input.push(userMessage(id, text, 'next'))
                  } else nextRun.add(sessionId)
                  return Effect.void
                })
              if (requested === undefined) yield* begin(crypto.randomUUID(), true)
              else yield* dispatch(requested)
              return toMessage(db.message(id)!)
            }),

          getMessage: (id) =>
            Effect.suspend(() => {
              const message = db.message(id)
              return message
                ? Effect.succeed(toMessage(message))
                : Effect.fail(new MessageNotFound({ id }))
            }),
        })
      }),
    )
}
