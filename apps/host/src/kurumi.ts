import { randomBytes } from 'node:crypto'

import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { ensureImage, readActions } from '@kurumi/agent/image'
import { removeLabeled } from '@kurumi/agent/sandbox'
import { type PluginBinding, templates } from '@kurumi/connections/model'
import { ConnectionError, openConnections } from '@kurumi/connections/store'
import {
  type Action,
  ActionsUnavailable,
  type Connection,
  ConnectionNotFound,
  ConnectionRejected,
  type HostStatus,
  type Run,
  RunNotFound,
  RunRejected,
  type RunStatus,
  type Template,
} from '@kurumi/host-api'
import { Cause, Context, Effect, Exit, FiberSet, Layer } from 'effect'

import type { PluginUse } from './codemode.ts'
import { dockerLabel, executeRun, RunSetupError, runDirs } from './run.ts'

const modelApi = 'api.anthropic.com:443'

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const reasonOf = (cause: Cause.Cause<unknown>) => {
  const e = Cause.squash(cause)
  return e instanceof RunSetupError ? e.message : Cause.pretty(cause)
}

const statusOf = (result: SDKResultMessage): RunStatus =>
  result.subtype === 'success' && !result.is_error
    ? { _tag: 'succeeded', result: result.result }
    : { _tag: 'failed', reason: result.subtype === 'success' ? result.result : result.subtype }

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
    readonly listRuns: Effect.Effect<readonly Run[]>
    readonly getRun: (id: string) => Effect.Effect<Run, RunNotFound>
    readonly startRun: (input: {
      readonly prompt: string
      readonly connectionNames: readonly string[]
    }) => Effect.Effect<Run, RunRejected>
  }
>()('kurumi/host/Kurumi') {
  static readonly layer = (home: string) =>
    Layer.effect(
      Kurumi,
      Effect.gen(function* () {
        yield* Effect.tryPromise(() => removeLabeled(dockerLabel(home))).pipe(
          Effect.catch((e) => Effect.logWarning('could not remove leftover runs', e)),
        )
        const store = yield* Effect.acquireRelease(
          Effect.sync(() => openConnections(home)),
          (s) => Effect.sync(s.close),
        )
        // Host が止まると、走っている Run の fiber を中断し、その片付けを待つ
        const fibers = yield* FiberSet.make()
        const runs = new Map<string, Run>()
        const startedAt = Date.now()
        const update = (id: string, change: (run: Run) => Run) => {
          const run = runs.get(id)
          if (run) runs.set(id, change(run))
        }

        return Kurumi.of({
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

          listRuns: Effect.sync(() => [...runs.values()].toReversed()),

          getRun: (id) => {
            const run = runs.get(id)
            return run ? Effect.succeed(run) : Effect.fail(new RunNotFound({ id }))
          },

          startRun: ({ prompt, connectionNames }) =>
            Effect.gen(function* () {
              const credentials = yield* Effect.try({
                try: () => store.credentials(connectionNames),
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
              const id = randomBytes(6).toString('hex')
              const run: Run = {
                id,
                prompt,
                connectionNames,
                plugins: [...new Set(uses.map((u) => u.plugin.name))],
                workspace: runDirs(home, id).workspaceDir,
                startedAt: Date.now(),
                status: { _tag: 'running' },
                events: [],
                toolCalls: [],
              }
              runs.set(id, run)
              yield* Effect.logInfo(`run ${id} started`, { connectionNames })
              const finish = (status: RunStatus) =>
                Effect.sync(() =>
                  update(id, (r) => ({ ...r, status, finishedAt: Date.now() })),
                ).pipe(Effect.andThen(Effect.logInfo(`run ${id} ${status._tag}`)))
              yield* FiberSet.run(
                fibers,
                executeRun({
                  home,
                  id,
                  prompt,
                  credentials,
                  plugins: uses,
                  onEvent: (e) => update(id, (r) => ({ ...r, events: [...r.events, e] })),
                  onToolCalls: (f) => update(id, (r) => ({ ...r, toolCalls: f(r.toolCalls) })),
                }).pipe(
                  Effect.onExit((exit) =>
                    finish(
                      Exit.isSuccess(exit)
                        ? statusOf(exit.value)
                        : {
                            _tag: 'failed',
                            reason: Exit.isFailure(exit) ? reasonOf(exit.cause) : '',
                          },
                    ),
                  ),
                ),
              )
              return run
            }),
        })
      }),
    )
}
