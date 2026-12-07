import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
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
  DeniedHostRejected,
  type HostStatus,
  type Run,
  RunNotFound,
  RunRejected,
  type RunStatus,
  type Session,
  SessionBusy,
  type SessionDetail,
  SessionNotFound,
  type Template,
} from '@kurumi/host-api'
import { Cause, Context, Effect, Exit, FiberMap, Layer, Semaphore, Struct } from 'effect'

import { writeCodemodeFiles } from './codemode.ts'
import {
  addDeniedHost,
  readDeniedHosts,
  removeDeniedHost,
  replaceDeniedHost,
} from './denied-hosts.ts'
import { dockerLabel, executeRun, RunSetupError, sessionLabel, sessionLabelKey } from './run.ts'
import {
  createSession,
  listSessionIds,
  newId,
  projectsDir,
  readRuns,
  recover,
  removeSession,
  type RunRecord,
  startOf,
  writeRun,
} from './sessions.ts'

const modelApi = 'api.anthropic.com:443'

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const deniedHostsEffect = (run: () => readonly string[]) =>
  Effect.try({ try: run, catch: (e) => new DeniedHostRejected({ message: messageOf(e) }) })

const reasonOf = (cause: Cause.Cause<unknown>) => {
  const e = Cause.squash(cause)
  return e instanceof RunSetupError ? e.message : Cause.pretty(cause)
}

const statusOf = (result: SDKResultMessage): RunStatus =>
  result.subtype === 'success' && !result.is_error
    ? { _tag: 'succeeded', result: result.result }
    : { _tag: 'failed', reason: result.subtype === 'success' ? result.result : result.subtype }

/** 最後の発言の uuid と始めた順の seq は、Host の中で会話記録の検査にだけ使い、Host API の応答に出さない */
const toRun = (r: RunRecord): Run => Struct.omit(r, ['uuid', 'seq'])

/** `seq` の無い記録は、どの番号の Run よりも前に始めている */
const seqOf = (r: RunRecord) => r.seq ?? 0

/** 応答には Plugin の名前だけを出す。秘密を入れる欄の名前は Host の中に留める */
const withPluginName = <T extends { readonly plugin?: PluginBinding }>({ plugin, ...rest }: T) =>
  plugin === undefined ? rest : { ...rest, plugin: plugin.name }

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
    readonly listDeniedHosts: Effect.Effect<readonly string[], DeniedHostRejected>
    readonly addDeniedHost: (host: string) => Effect.Effect<readonly string[], DeniedHostRejected>
    readonly replaceDeniedHost: (
      old: string,
      host: string,
    ) => Effect.Effect<readonly string[], DeniedHostRejected>
    readonly removeDeniedHost: (
      host: string,
    ) => Effect.Effect<readonly string[], DeniedHostRejected>
    readonly listRuns: Effect.Effect<readonly Run[]>
    readonly getRun: (id: string) => Effect.Effect<Run, RunNotFound>
    readonly startRun: (input: {
      readonly prompt: string
      readonly sessionId?: string | undefined
    }) => Effect.Effect<Run, RunRejected | SessionNotFound | SessionBusy>
    readonly cancelRun: (id: string) => Effect.Effect<Run, RunNotFound>
    readonly listSessions: Effect.Effect<readonly Session[]>
    readonly getSession: (id: string) => Effect.Effect<SessionDetail, SessionNotFound>
    readonly removeSession: (id: string) => Effect.Effect<void, SessionNotFound | SessionBusy>
  }
>()('kurumi/host/Kurumi') {
  static readonly layer = (home: string) =>
    Layer.effect(
      Kurumi,
      Effect.gen(function* () {
        yield* Effect.tryPromise(() => removeLabeled(dockerLabel(home))).pipe(
          Effect.catch((e) => Effect.logWarning('could not remove leftover runs', e)),
        )
        yield* Effect.promise(() => recover(home))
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
        // 古い順。走っている Run の Tool Call と出来事は、終えるまでここにだけある
        const runs = new Map<string, RunRecord>(
          listSessionIds(home)
            .flatMap((sid) => readRuns(home, sid))
            .toSorted((a, b) => seqOf(a) - seqOf(b) || a.startedAt - b.startedAt)
            .map((r) => [r.id, r]),
        )
        let lastSeq = [...runs.values()].reduce((max, r) => Math.max(max, seqOf(r)), 0)
        // Host が唯一の実行主体なので、Session の排他はメモリで足りる
        const busy = new Map<string, SessionBusy['reason']>()
        const startedAt = Date.now()
        const update = (id: string, change: (run: RunRecord) => RunRecord) => {
          const run = runs.get(id)
          if (run) runs.set(id, change(run))
        }
        // macOS は大文字と小文字を区別せずにパスを開くので、記録の ID と完全に一致するかで探す
        const sessionOf = (id: string): Session | undefined => {
          const first = [...runs.values()].find((r) => r.sessionId === id)
          if (first === undefined) return undefined
          const reason = busy.get(id)
          return {
            id,
            createdAt: first.startedAt,
            ...(reason?._tag === 'running' ? { runningRunId: reason.runId } : {}),
          }
        }
        const findSession = (id: string) => {
          const session = sessionOf(id)
          return session ? Effect.succeed(session) : Effect.fail(new SessionNotFound({ id }))
        }
        const sandboxLabels = (id: string) => [dockerLabel(home), sessionLabel(id)]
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
              return yield* restore(
                Effect.tryPromise(() => removeLabeledContainers(sandboxLabels(id))).pipe(
                  Effect.tapError((e) =>
                    Effect.logWarning(
                      `could not confirm the old agent sandbox of ${id} is gone`,
                      e,
                    ),
                  ),
                  Effect.mapError(() => new SessionBusy({ id, reason: { _tag: 'staleSandbox' } })),
                ),
              ).pipe(
                Effect.andThen(use),
                Effect.onError(() => release(id)),
              )
            }),
          )
        const latestUuid = (sessionId: string) =>
          [...runs.values()].findLast((r) => r.sessionId === sessionId && r.uuid !== undefined)
            ?.uuid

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
              runningRuns: [...runs.values()].filter((r) => r.status._tag === 'running').length,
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

          listDeniedHosts: deniedHostsEffect(() => [...readDeniedHosts(home)]),
          addDeniedHost: (host) => deniedHostsEffect(() => addDeniedHost(home, host)),
          replaceDeniedHost: (old, host) =>
            deniedHostsEffect(() => replaceDeniedHost(home, old, host)),
          removeDeniedHost: (host) => deniedHostsEffect(() => removeDeniedHost(home, host)),

          listRuns: Effect.sync(() => [...runs.values()].toReversed().map(toRun)),

          getRun: (id) => {
            const run = runs.get(id)
            return run ? Effect.succeed(toRun(run)) : Effect.fail(new RunNotFound({ id }))
          },

          // fiber は Agent Sandbox と Credential Gateway を消し、記録を書き終えてから終わるので、返す Run は片付けの後のもの
          cancelRun: (id) =>
            Effect.gen(function* () {
              if (runs.get(id)?.status._tag === 'running') {
                cancelled.add(id)
                yield* FiberMap.remove(fibers, id)
              }
              const run = runs.get(id)
              return run ? toRun(run) : yield* new RunNotFound({ id })
            }),

          listSessions: Effect.sync(() =>
            [...new Set([...runs.values()].map((r) => r.sessionId))]
              .flatMap((id) => sessionOf(id) ?? [])
              .toSorted((a, b) => b.createdAt - a.createdAt),
          ),

          getSession: (id) =>
            Effect.gen(function* () {
              const session = yield* findSession(id)
              // 動いている Run のコンテナは古くない
              const staleSandbox =
                session.runningRunId !== undefined
                  ? false
                  : yield* Effect.tryPromise(() => labeledContainers(sandboxLabels(id))).pipe(
                      Effect.map((ids) => ids.length > 0),
                      Effect.orElseSucceed(() => true),
                    )
              return {
                session,
                runs: [...runs.values()]
                  .filter((r) => r.sessionId === id)
                  .toReversed()
                  .map(toRun),
                staleSandbox,
              }
            }),

          removeSession: (id) =>
            Effect.gen(function* () {
              yield* claim(
                id,
                { _tag: 'removing' },
                Effect.promise(() => removeSession(home, id)).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      for (const r of runs.values()) if (r.sessionId === id) runs.delete(r.id)
                    }),
                  ),
                  Effect.ensuring(release(id)),
                ),
              )
              yield* Effect.logInfo(`session ${id} removed`)
            }),

          startRun: ({ prompt, sessionId: requested }) =>
            Effect.gen(function* () {
              const credentials = yield* Effect.try({
                try: () => store.credentials(),
                catch: (e) => new RunRejected({ message: messageOf(e) }),
              })
              const deniedHosts = yield* Effect.try({
                try: () => readDeniedHosts(home),
                catch: (e) => new RunRejected({ message: messageOf(e) }),
              })
              if (!credentials.has(modelApi))
                return yield* new RunRejected({
                  message: `enable a connection for ${modelApi} (e.g. anthropic)`,
                })
              const sessionId = requested ?? crypto.randomUUID()
              const id = newId()
              const finish = (status: RunStatus) =>
                Effect.sync(() =>
                  update(id, (r) => ({
                    // 止めたコンテナは、流した発言を会話記録に書き終えていないことがあるので、前の Run の uuid で始め方を決めさせる
                    ...(status._tag === 'interrupted' ? Struct.omit(r, ['uuid']) : r),
                    status,
                    finishedAt: Date.now(),
                  })),
                ).pipe(
                  Effect.andThen(Effect.try(() => writeRun(home, runs.get(id)!))),
                  Effect.catch((e) => Effect.logWarning(`could not record run ${id}`, e)),
                  Effect.ensuring(release(sessionId)),
                  Effect.andThen(Effect.logInfo(`run ${id} ${status._tag}`)),
                )
              const projects = projectsDir(home, sessionId)
              const execute = Effect.gen(function* () {
                const start = yield* Effect.promise(() =>
                  startOf(projects, sessionId, latestUuid(sessionId)),
                )
                if (start === undefined)
                  return yield* Effect.fail(
                    new RunSetupError(
                      `the conversation transcript is lost, so the agent would not know the earlier conversation of session ${sessionId}`,
                    ),
                  )
                yield* syncFiles
                return yield* executeRun({
                  home,
                  id,
                  sessionId,
                  prompt,
                  projectsDir: projects,
                  start,
                  credentials,
                  deniedHosts,
                  onEvent: (e) => update(id, (r) => ({ ...r, events: [...r.events, e] })),
                  onToolCalls: (f) => update(id, (r) => ({ ...r, toolCalls: f(r.toolCalls) })),
                  onUuid: (uuid) => update(id, (r) => ({ ...r, uuid })),
                })
              })
              // 記録・排他・fiber を 1 つの同期の区間で揃え、API が記録の無い Run の ID を見せないようにする
              const begin = Effect.sync(() => {
                const run: RunRecord = {
                  id,
                  prompt,
                  sessionId,
                  startedAt: Date.now(),
                  seq: ++lastSeq,
                  status: { _tag: 'running' },
                  events: [],
                  toolCalls: [],
                }
                // Agent Sandbox を作る前に書くので、落ちた Host が残したコンテナには必ず Run の記録がある
                if (requested === undefined) createSession(home, run)
                else writeRun(home, run)
                runs.set(id, run)
                busy.set(sessionId, { _tag: 'running', runId: id })
                fork(
                  id,
                  execute.pipe(
                    Effect.onExit((exit) =>
                      finish(
                        Exit.isSuccess(exit)
                          ? statusOf(exit.value)
                          : Cause.hasInterruptsOnly(exit.cause)
                            ? { _tag: 'interrupted', by: cancelled.delete(id) ? 'user' : 'host' }
                            : { _tag: 'failed', reason: reasonOf(exit.cause) },
                      ),
                    ),
                  ),
                )
                return run
              })
              // 新しい Session には前の Run のコンテナが無く、確かめる間はまだ Run が無いので古い Agent Sandbox を理由に断る
              const run = yield* requested === undefined
                ? begin
                : claim(sessionId, { _tag: 'staleSandbox' }, begin)
              yield* Effect.logInfo(`run ${id} started`)
              return toRun(run)
            }),
        })
      }),
    )
}
