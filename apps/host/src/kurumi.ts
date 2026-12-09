import { ensureImage, readActions } from '@kurumi/agent/image'
import { removeLabeledContainers } from '@kurumi/agent/sandbox'
import { modelApi, type PluginBinding, templates } from '@kurumi/connections/model'
import { openConnections } from '@kurumi/connections/store'
import {
  type Action,
  ActionsUnavailable,
  type Connection,
  ConnectionNotFound,
  ConnectionRejected,
  type HostStatus,
  type Template,
} from '@kurumi/host-api'
import { Clock, Context, Deferred, Effect, Layer } from 'effect'

import { makeCodemodeFiles, usableActions } from './codemode.ts'
import { openKurumiDb } from './db.ts'
import { readDeniedHosts } from './denied-hosts.ts'
import { dockerLabel, RunSetupError } from './execution/run.ts'
import { makeSessionRuns, type SessionRunOperations } from './execution/session-runs.ts'
import { projectsDir, recover } from './home.ts'
import { makeRunTags, serveInternalApi } from './internal-api.ts'
import { makeSchedules, type ScheduleOperations } from './schedules/schedules.ts'
import { unreadOf } from './transcript.ts'

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** 応答には Plugin の名前だけを出す。秘密を入れる欄の名前は Host の中に留める */
const withPluginName = <T extends { readonly plugin?: PluginBinding }>({ plugin, ...rest }: T) =>
  plugin === undefined ? rest : { ...rest, plugin: plugin.name }

/** Host の唯一のユースケースの入口。HTTP にも CLI にも依存しない */
export class Kurumi extends Context.Service<
  Kurumi,
  ScheduleOperations &
    SessionRunOperations & {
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
    }
>()('kurumi/host/Kurumi') {
  static readonly layer = (home: string, deniedHostsFile: string) =>
    Layer.effect(
      Kurumi,
      Effect.gen(function* () {
        const leftoversGone = yield* Effect.tryPromise(() =>
          removeLabeledContainers([dockerLabel(home)]),
        ).pipe(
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
        const codemode = makeCodemodeFiles(home, () => store.list().filter((c) => c.enabled))
        // Docker が上がっていなくても Host API は起きる
        yield* codemode.sync.pipe(
          Effect.catch((e) =>
            Effect.logWarning('could not write the Action rule and the Codemode config', e),
          ),
          Effect.forkScoped,
        )
        const runTags = makeRunTags()
        const internalUrl = yield* Deferred.make<string>()
        const startedAt = yield* Clock.currentTimeMillis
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
        const runs = yield* makeSessionRuns({
          home,
          db,
          settings,
          syncCodemode: codemode.sync,
          internalUrl: Deferred.await(internalUrl),
          runTags,
        })
        const schedules = makeSchedules(db, runs.startOccurrenceRun, runs.hostStopping)
        const service = Kurumi.of({
          ...schedules.operations,
          ...runs.operations,
          status: Effect.map(runs.sandboxes, (s) => ({
            startedAt,
            home,
            pid: process.pid,
            ...s,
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
              return usableActions(await readActions(await ensureImage()), plugins)
            },
            catch: (e) => new ActionsUnavailable({ message: messageOf(e) }),
          }),

          addConnection: ({ template, name, secret }) =>
            Effect.try({
              try: () => withPluginName(store.add(template, name, secret)),
              catch: (e) => new ConnectionRejected({ message: messageOf(e) }),
            }).pipe(Effect.tap(() => codemode.changed)),

          setConnectionEnabled: (name, enabled) =>
            Effect.try({
              try: () => {
                store.setEnabled(name, enabled)
                return withPluginName(store.list().find((c) => c.name === name)!)
              },
              catch: () => new ConnectionNotFound({ name }),
            }).pipe(Effect.tap(() => codemode.changed)),

          removeConnection: (name) =>
            Effect.try({
              try: () => store.remove(name),
              catch: () => new ConnectionNotFound({ name }),
            }).pipe(Effect.andThen(codemode.changed)),
        })
        yield* Deferred.succeed(internalUrl, yield* serveInternalApi(service, runTags))
        yield* schedules.loop.pipe(Effect.forkScoped)
        return service
      }),
    )
}
