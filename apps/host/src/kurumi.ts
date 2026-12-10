import { modelApi, templates } from '@kurumi/connections/model'
import { openConnections } from '@kurumi/connections/store'
import { type Action, ActionsUnavailable, type HostStatus } from '@kurumi/host-api'
import { Clock, Context, Deferred, Effect, Layer } from 'effect'

import { AgentSandbox, RunSetupError } from './agent-sandbox/service.ts'
import { makeCodemodeFiles, usableActions } from './codemode.ts'
import { type ConnectionOperations, makeConnections } from './connections/connections.ts'
import { openKurumiDb } from './db/kurumi-db.ts'
import { readDeniedHosts } from './denied-hosts.ts'
import { makeSessionRuns, type SessionRunOperations } from './execution/session-runs.ts'
import { recover } from './home.ts'
import { makeRunTags, serveInternalApi } from './internal-api.ts'
import { makeSchedules, type ScheduleOperations } from './schedules/schedules.ts'

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Host の唯一のユースケースの入口。HTTP にも CLI にも依存しない */
export class Kurumi extends Context.Service<
  Kurumi,
  ScheduleOperations &
    SessionRunOperations &
    ConnectionOperations & {
      readonly status: Effect.Effect<HostStatus>
      readonly listActions: Effect.Effect<readonly Action[], ActionsUnavailable>
    }
>()('kurumi/host/Kurumi') {
  static readonly layer = (home: string, deniedHostsFile: string) =>
    Layer.effect(
      Kurumi,
      Effect.gen(function* () {
        const sandbox = yield* AgentSandbox
        const leftoversGone = yield* sandbox.clear().pipe(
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
        const unreadByRun = yield* leftoversGone
          ? Effect.all(
              db.runningRuns().map((r) => sandbox.unread(r.sessionId, db.pendingAmong(r.sent))),
            )
          : Effect.succeed([])
        yield* Effect.sync(() =>
          db.interruptRunning(new Set(unreadByRun.flatMap((ids) => [...ids]))),
        )
        const store = yield* Effect.acquireRelease(
          Effect.sync(() => openConnections(home)),
          (s) => Effect.sync(s.close),
        )
        const codemode = makeCodemodeFiles(
          home,
          () => store.list().filter((c) => c.enabled),
          sandbox.actions,
        )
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
          ...makeConnections(store, codemode.changed),
          status: Effect.map(runs.sandboxes, (s) => ({
            startedAt,
            home,
            pid: process.pid,
            ...s,
          })),
          listActions: sandbox.actions.pipe(
            Effect.map((actions) =>
              usableActions(
                actions,
                new Set(Object.values(templates).flatMap((t) => (t.plugin ? [t.plugin.name] : []))),
              ),
            ),
            Effect.mapError((e) => new ActionsUnavailable({ message: messageOf(e) })),
          ),
        })
        yield* Deferred.succeed(internalUrl, yield* serveInternalApi(service, runTags))
        yield* schedules.loop.pipe(Effect.forkScoped)
        return service
      }),
    )
}
