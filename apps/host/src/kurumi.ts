import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { ensureImage, readActions } from '@kurumi/agent/image'
import { labeledContainers, removeLabeled, removeLabeledContainers } from '@kurumi/agent/sandbox'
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
  type InstructionFile,
  type Run,
  RunNotFound,
  RunRejected,
  type RunStatus,
  type Template,
  UserInstructionNotFound,
  UserInstructionsConflict,
  UserInstructionsRejected,
  type UserInstructionsEntry,
  type UserInstructionsFile,
  type Workspace,
  WorkspaceBusy,
  type WorkspaceDetail,
  WorkspaceNotFound,
} from '@kurumi/host-api'
import { Cause, Context, Effect, Exit, FiberMap, Layer, Struct } from 'effect'

import type { PluginUse } from './codemode.ts'
import {
  addDeniedHost,
  readDeniedHosts,
  removeDeniedHost,
  replaceDeniedHost,
} from './denied-hosts.ts'
import { readKurumiInstructions } from './kurumi-instructions.ts'
import { dockerLabel, executeRun, RunSetupError, workspaceLabel } from './run.ts'
import { makeUserInstructions } from './user-instructions.ts'
import {
  createWorkspace,
  listWorkspaces,
  newId,
  projectsDir,
  readRuns,
  readWorkspace,
  recover,
  resetSession,
  removeWorkspace,
  type RunRecord,
  startOf,
  type StoredWorkspace,
  writeRun,
} from './workspaces.ts'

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

/** 最後の発言の uuid は会話記録の検査にだけ使い、Host API の応答に出さない */
const toRun = (r: RunRecord): Run => Struct.omit(r, ['uuid'])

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
      readonly connectionNames: readonly string[]
      readonly workspaceId?: string | undefined
    }) => Effect.Effect<Run, RunRejected | WorkspaceNotFound | WorkspaceBusy>
    readonly cancelRun: (id: string) => Effect.Effect<Run, RunNotFound>
    readonly listWorkspaces: Effect.Effect<readonly Workspace[]>
    readonly getWorkspace: (id: string) => Effect.Effect<WorkspaceDetail, WorkspaceNotFound>
    readonly resetWorkspace: (
      id: string,
    ) => Effect.Effect<Workspace, WorkspaceNotFound | WorkspaceBusy>
    readonly removeWorkspace: (id: string) => Effect.Effect<void, WorkspaceNotFound | WorkspaceBusy>
    readonly kurumiInstructions: Effect.Effect<readonly InstructionFile[]>
    readonly listUserInstructions: Effect.Effect<
      readonly UserInstructionsEntry[],
      UserInstructionsRejected
    >
    readonly readUserInstruction: (
      path: string,
    ) => Effect.Effect<UserInstructionsFile, UserInstructionNotFound | UserInstructionsRejected>
    readonly writeUserInstruction: (input: {
      readonly path: string
      readonly content: string
      readonly hash?: string | undefined
    }) => Effect.Effect<UserInstructionsEntry, UserInstructionsConflict | UserInstructionsRejected>
    readonly removeUserInstruction: (
      path: string,
      hash: string,
    ) => Effect.Effect<void, UserInstructionsConflict | UserInstructionsRejected>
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
        // Host が止まると、走っている Run の fiber を中断し、その片付けを待つ
        const fibers = yield* FiberMap.make<string>()
        // Run の記録と fiber の登録の間に止める要求が入らないよう、同期で fork する
        const fork = yield* FiberMap.runtime(fibers)()
        // 利用者が止めた Run。中断を interrupted（user）と interrupted（host）に分ける
        const cancelled = new Set<string>()
        // 古い順。走っている Run の Tool Call と出来事は、終えるまでここにだけある
        const runs = new Map<string, RunRecord>(
          listWorkspaces(home)
            .flatMap((w) => readRuns(home, w.id))
            .toSorted((a, b) => a.startedAt - b.startedAt)
            .map((r) => [r.id, r]),
        )
        // Host が唯一の実行主体なので、Workspace の排他はメモリで足りる
        const busy = new Map<string, WorkspaceBusy['reason']>()
        // 正本に触る操作の排他を 1 つにするため、Run と Host API で同じものを使う
        const userInstructions = yield* makeUserInstructions(home)
        const startedAt = Date.now()
        const update = (id: string, change: (run: RunRecord) => RunRecord) => {
          const run = runs.get(id)
          if (run) runs.set(id, change(run))
        }
        const withRunning = (w: StoredWorkspace): Workspace => {
          const reason = busy.get(w.id)
          return reason?._tag === 'running' ? { ...w, runningRunId: reason.runId } : w
        }
        const findWorkspace = (id: string) => {
          const w = readWorkspace(home, id)
          return w ? Effect.succeed(w) : Effect.fail(new WorkspaceNotFound({ id }))
        }
        const sandboxLabels = (id: string) => [dockerLabel(home), workspaceLabel(id)]
        const release = (id: string) => Effect.sync(() => busy.delete(id))
        /** 失敗と中断では排他を外し、成功した `use` が排他を外す役目を引き継ぐ */
        const claim = <A, E>(
          id: string,
          reason: WorkspaceBusy['reason'],
          use: Effect.Effect<A, E>,
        ) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const held = busy.get(id)
              if (held) return yield* new WorkspaceBusy({ id, reason: held })
              busy.set(id, reason)
              return yield* restore(
                Effect.tryPromise(() => removeLabeledContainers(sandboxLabels(id))).pipe(
                  Effect.tapError((e) =>
                    Effect.logWarning(
                      `could not confirm the old agent sandbox of ${id} is gone`,
                      e,
                    ),
                  ),
                  Effect.mapError(
                    () => new WorkspaceBusy({ id, reason: { _tag: 'staleSandbox' } }),
                  ),
                ),
              ).pipe(
                Effect.andThen(use),
                Effect.onError(() => release(id)),
              )
            }),
          )
        const latestUuid = (w: StoredWorkspace) =>
          [...runs.values()].findLast(
            (r) => r.workspaceId === w.id && r.sessionId === w.sessionId && r.uuid !== undefined,
          )?.uuid

        return Kurumi.of({
          kurumiInstructions: Effect.sync(readKurumiInstructions),
          listUserInstructions: userInstructions.list,
          readUserInstruction: userInstructions.read,
          writeUserInstruction: userInstructions.write,
          removeUserInstruction: userInstructions.remove,

          status: Effect.sync(() => ({
            startedAt,
            home,
            pid: process.pid,
            runningRuns: [...runs.values()].filter((r) => r.status._tag === 'running').length,
          })),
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
                  ...(t.plugin ? { plugin: t.plugin } : {}),
                })
              },
              catch: (e) => new ConnectionRejected({ message: messageOf(e) }),
            }),

          removeConnection: (name) =>
            Effect.try({
              try: () => store.remove(name),
              catch: () => new ConnectionNotFound({ name }),
            }),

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

          listWorkspaces: Effect.sync(() =>
            listWorkspaces(home)
              .toSorted((a, b) => b.createdAt - a.createdAt)
              .map(withRunning),
          ),

          getWorkspace: (id) =>
            Effect.gen(function* () {
              const w = yield* findWorkspace(id)
              // 動いている Run のコンテナは古くない
              const staleSandbox =
                busy.get(w.id)?._tag === 'running'
                  ? false
                  : yield* Effect.tryPromise(() => labeledContainers(sandboxLabels(w.id))).pipe(
                      Effect.map((ids) => ids.length > 0),
                      Effect.orElseSucceed(() => true),
                    )
              return {
                workspace: withRunning(w),
                runs: [...runs.values()]
                  .filter((r) => r.workspaceId === w.id)
                  .toReversed()
                  .map(toRun),
                staleSandbox,
              }
            }),

          resetWorkspace: (id) =>
            Effect.gen(function* () {
              const w = yield* findWorkspace(id)
              return yield* claim(
                w.id,
                { _tag: 'resetting' },
                Effect.promise(() => resetSession(home, w)).pipe(Effect.ensuring(release(w.id))),
              )
            }),

          removeWorkspace: (id) =>
            Effect.gen(function* () {
              yield* findWorkspace(id)
              yield* claim(
                id,
                { _tag: 'removing' },
                Effect.promise(() => removeWorkspace(home, id)).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      for (const r of runs.values()) if (r.workspaceId === id) runs.delete(r.id)
                    }),
                  ),
                  Effect.ensuring(release(id)),
                ),
              )
              yield* Effect.logInfo(`workspace ${id} removed`)
            }),

          startRun: ({ prompt, connectionNames, workspaceId }) =>
            Effect.gen(function* () {
              const credentials = yield* Effect.try({
                try: () => store.credentials(connectionNames),
                catch: (e) => new RunRejected({ message: messageOf(e) }),
              })
              const deniedHosts = yield* Effect.try({
                try: () => readDeniedHosts(home),
                catch: (e) => new RunRejected({ message: messageOf(e) }),
              })
              if (!credentials.has(modelApi))
                return yield* new RunRejected({
                  message: `name a connection for ${modelApi} (e.g. anthropic)`,
                })
              const connections = new Map(store.list().map((c) => [c.name, c]))
              const uses: PluginUse[] = [...new Set(connectionNames)].flatMap((name) => {
                const plugin = connections.get(name)?.plugin
                return plugin === undefined ? [] : [{ connection: name, plugin }]
              })
              const workspace =
                workspaceId === undefined
                  ? createWorkspace(home)
                  : yield* findWorkspace(workspaceId)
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
                  Effect.ensuring(release(workspace.id)),
                  Effect.andThen(Effect.logInfo(`run ${id} ${status._tag}`)),
                )
              const projects = projectsDir(home, workspace.id, workspace.sessionId)
              const execute = Effect.gen(function* () {
                const start = yield* Effect.promise(() =>
                  startOf(projects, workspace.sessionId, latestUuid(workspace)),
                )
                if (start === undefined)
                  return yield* Effect.fail(
                    new RunSetupError(
                      `the conversation transcript is lost, so the agent would not know the earlier conversation of session ${workspace.sessionId}`,
                    ),
                  )
                return yield* executeRun({
                  home,
                  id,
                  workspaceId: workspace.id,
                  prompt,
                  workspaceDir: workspace.files,
                  projectsDir: projects,
                  start,
                  credentials,
                  deniedHosts,
                  plugins: uses,
                  onEvent: (e) => update(id, (r) => ({ ...r, events: [...r.events, e] })),
                  onToolCalls: (f) => update(id, (r) => ({ ...r, toolCalls: f(r.toolCalls) })),
                  onUuid: (uuid) => update(id, (r) => ({ ...r, uuid })),
                  userInstructions,
                  onUserInstructions: (reflection) =>
                    update(id, (r) => ({ ...r, userInstructions: reflection })),
                })
              })
              // 記録・排他・fiber を 1 つの同期の区間で揃え、API が記録の無い Run の ID を見せないようにする
              const begin = Effect.sync(() => {
                const run: RunRecord = {
                  id,
                  prompt,
                  connectionNames,
                  plugins: [...new Set(uses.map((u) => u.plugin.name))],
                  workspaceId: workspace.id,
                  sessionId: workspace.sessionId,
                  startedAt: Date.now(),
                  status: { _tag: 'running' },
                  events: [],
                  toolCalls: [],
                }
                // Agent Sandbox を作る前に書くので、落ちた Host が残したコンテナには必ず Run の記録がある
                writeRun(home, run)
                runs.set(id, run)
                busy.set(workspace.id, { _tag: 'running', runId: id })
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
              // 新しい Workspace には前の Run のコンテナが無く、確かめる間はまだ Run が無いので古い Agent Sandbox を理由に断る
              const run = yield* workspaceId === undefined
                ? begin
                : claim(workspace.id, { _tag: 'staleSandbox' }, begin)
              yield* Effect.logInfo(`run ${id} started`, { connectionNames })
              return toRun(run)
            }),
        })
      }),
    )
}
