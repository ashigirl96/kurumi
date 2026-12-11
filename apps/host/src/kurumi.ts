import type { ImageAction } from '@kurumi/agent/image'
import { type GrantSnapshot, modelApi } from '@kurumi/connections/model'
import { openConnections } from '@kurumi/connections/store'
import {
  type Action,
  ActionsUnavailable,
  type AgentNotFound,
  type HostStatus,
} from '@kurumi/host-api'
import { Clock, Context, Deferred, Effect, Layer } from 'effect'

import { makeAgentDeletion } from './agent-deletion.ts'
import { AgentSandbox, RunSetupError } from './agent-sandbox/service.ts'
import { type AgentOperations, agentIdOf, makeAgents } from './agents.ts'
import { actionGuideOf, codemodeConfigOf, usableActions } from './codemode.ts'
import {
  type ConnectionOperations,
  type GrantOperations,
  makeConnections,
  makeGrants,
} from './connections/connections.ts'
import { openKurumiDb } from './db/kurumi-db.ts'
import { readDeniedHosts } from './denied-hosts.ts'
import { makeRevocations } from './execution/revocation.ts'
import { makeSessionRuns, type SessionRunOperations } from './execution/session-runs.ts'
import { recover } from './home.ts'
import { makeRunTags, serveInternalApi } from './internal-api.ts'
import {
  type HostScheduleOperations,
  makeSchedules,
  type ScheduleOperations,
} from './schedules/schedules.ts'

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const requireModelGrant = (agentName: string, snapshot: GrantSnapshot) =>
  snapshot.credentials.has(modelApi)
    ? Effect.void
    : Effect.fail(
        new RunSetupError(
          `Agent ${agentName} has no Grant for a Connection to ${modelApi}; add one with \`kurumi grant add <connection> --agent ${agentName}\` (e.g. anthropic)`,
        ),
      )

const shellSettingsFor = (deniedHostsFile: string) => (snapshot: GrantSnapshot) =>
  Effect.try({
    try: () => ({
      credentials: snapshot.credentials,
      deniedHosts: readDeniedHosts(deniedHostsFile),
      codemodeConfig: codemodeConfigOf(snapshot.grants),
    }),
    catch: (e) => new RunSetupError(messageOf(e)),
  })

/** Host の唯一のユースケースの入口。HTTP にも CLI にも依存しない */
export class Kurumi extends Context.Service<
  Kurumi,
  AgentOperations &
    ScheduleOperations &
    HostScheduleOperations &
    SessionRunOperations &
    ConnectionOperations &
    GrantOperations & {
      readonly status: Effect.Effect<HostStatus>
      /** `agent` は Agent の名前。省くと Default Agent */
      readonly listActions: (
        agent?: string,
      ) => Effect.Effect<readonly Action[], ActionsUnavailable | AgentNotFound>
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
        yield* Effect.promise(() => recover(home, db.sessionIds(), db.defaultAgentId()))
        const unreadByRun = yield* leftoversGone
          ? Effect.all(
              db.runningRuns().map((r) => sandbox.unread(r.sessionId, db.pendingAmong(r.sent))),
            )
          : Effect.succeed([])
        yield* Effect.sync(() =>
          db.interruptRunning(new Set(unreadByRun.flatMap((ids) => [...ids]))),
        )
        const store = yield* Effect.acquireRelease(
          Effect.sync(() => openConnections(home, db.defaultAgentId())),
          (s) => Effect.sync(s.close),
        )
        // イメージの Action は Host が動く間は変わらないので、読めたら覚え、Run ごとに Docker を呼ばない
        let knownActions: readonly ImageAction[] | undefined
        const readActions = Effect.suspend(() =>
          knownActions !== undefined
            ? Effect.succeed(knownActions)
            : sandbox.actions.pipe(
                Effect.tap((actions) =>
                  Effect.sync(() => {
                    knownActions = actions
                  }),
                ),
              ),
        )
        // Docker が上がっていなくても Host API は起きる
        yield* readActions.pipe(
          Effect.catch((e) => Effect.logWarning('could not read the Action list', e)),
          Effect.forkScoped,
        )
        const runTags = makeRunTags()
        const revocations = makeRevocations()
        const deletion = makeAgentDeletion({ home, db, store, sandbox, revocations })
        // 消しかけの Agent は、Run も Occurrence も始まる前に消し終える
        yield* deletion.resumeAll
        const internalUrl = yield* Deferred.make<string>()
        const startedAt = yield* Clock.currentTimeMillis
        const readSnapshot = (agentId: string) =>
          Effect.try({
            try: () => store.snapshot(agentId),
            catch: (e) => new RunSetupError(messageOf(e)),
          })
        const shellSettingsOf = shellSettingsFor(deniedHostsFile)
        // 1 度の Grant の読みから、Credential の表・Codemode の設定・Action の案内をすべて作る
        const settings = (agentId: string, snapshot: GrantSnapshot) =>
          Effect.gen(function* () {
            yield* requireModelGrant(db.agentNameOf(agentId)!, snapshot)
            const shell = yield* shellSettingsOf(snapshot)
            const actions = yield* readActions.pipe(
              Effect.mapError(
                (e) => new RunSetupError(`the Action list is unavailable: ${messageOf(e)}`),
              ),
            )
            return { ...shell, actionGuide: actionGuideOf(snapshot.grants, actions) }
          })
        const precheck = (agentId: string) =>
          Effect.flatMap(readSnapshot(agentId), (snapshot) =>
            requireModelGrant(db.agentNameOf(agentId)!, snapshot).pipe(Effect.andThen(shellSettingsOf(snapshot))),
          ).pipe(Effect.asVoid)
        const runs = yield* makeSessionRuns({
          home,
          db,
          grantsOf: store.snapshot,
          settings,
          shellSettings: shellSettingsOf,
          precheck,
          internalUrl: Deferred.await(internalUrl),
          runTags,
          revocations,
        })
        const schedules = makeSchedules(db, runs.startOccurrenceRun, runs.hostStopping)
        const service = Kurumi.of({
          ...makeAgents(db, () => Date.now()),
          deleteAgent: deletion.deleteAgent,
          ...schedules.operations,
          ...schedules.hostOperations,
          ...runs.operations,
          ...makeConnections(store, revocations.revoking),
          ...makeGrants(
            store,
            { idOf: db.agentIdOf, defaultId: db.defaultAgentId },
            revocations.revoking,
          ),
          status: Effect.gen(function* () {
            const s = yield* runs.sandboxes
            const shells = yield* deletion.leftoverShells
            return {
              startedAt,
              home,
              pid: process.pid,
              runningRuns: s.runningRuns,
              leftoverSandboxes:
                s.leftoverSandboxes === 'unknown' || shells === 'unknown'
                  ? ('unknown' as const)
                  : s.leftoverSandboxes + shells,
            }
          }),
          listActions: (agent) =>
            Effect.gen(function* () {
              const agentId = yield* agentIdOf(db, agent)
              const actions = yield* readActions.pipe(
                Effect.mapError((e) => new ActionsUnavailable({ message: messageOf(e) })),
              )
              return usableActions(actions, store.grants(agentId))
            }),
        })
        yield* Deferred.succeed(internalUrl, yield* serveInternalApi(service, runTags))
        yield* schedules.loop.pipe(Effect.forkScoped)
        return service
      }),
    )
}
