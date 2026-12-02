import type { ConnectorSandbox } from '@kurumi/agent-runtime/connector-sandbox'
import { type ConnectorLimits, makeConnectors } from '@kurumi/agent-runtime/connectors'
import type { Sandbox } from '@kurumi/agent-runtime/sandbox'
import { ConnectionStore, findConnection, listConnections } from '@kurumi/connections/store'
import { type CaFiles, ensureCa } from '@kurumi/credential-gateway/ca'
import { type UpstreamOverrides, startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import { preview } from '@kurumi/credential-gateway/pipeline'
import { listAssignments } from '@kurumi/instance/assignment'
import { InstanceDb } from '@kurumi/instance/store'
import { Effect, Layer, type Scope } from 'effect'

import { storeLayer } from './connection-store.ts'
import type { Keychain } from './credentials/keychain.ts'
import { dbLayer } from './db.ts'
import { makeEntrance } from './entrance.ts'
import { type StartupFailure, failure } from './exit-codes.ts'
import { gatewayPorts } from './gateway-ports.ts'
import type { KurumiHome, Origin, Places } from './home.ts'
import { caDir, instanceDbPath } from './paths.ts'
import { serve } from './serve.ts'
import { checkAgentConnections, startupHead } from './startup.ts'

export type HostOptions = {
  readonly entry: { readonly origin: Origin; readonly places: Places; readonly homePath: string }
  readonly instance: string
  /** Slack の値は、#113 までは鍵束から読む */
  readonly keychain: Keychain
  /** `main.ts` は本物の Docker と中継を、試験の fixture は偽の Agent Sandbox を渡す */
  readonly sandbox: (wire: {
    readonly gatewayPort: number
    readonly ca: CaFiles
    readonly image: string
    readonly home: KurumiHome
    readonly connectorImage: string
  }) => Effect.Effect<
    { readonly sandbox: Sandbox; readonly connectors: ConnectorSandbox },
    StartupFailure,
    Scope.Scope
  >
  /** 試験だけが渡す。本番の入口（`main.ts`）は渡さない */
  readonly upstream?: UpstreamOverrides
  /** Connector の 1 つの要求の、送信から応答を読み切るまでの上限。試験だけが縮める */
  readonly callTimeoutMs?: number
  readonly connectorLimits?: ConnectorLimits
  readonly slackApiBase: string
  readonly log: (entry: object) => void
}

/** Instance の DB の確かめ（`startupHead`）の後で、DB と保管を 1 回だけ開き、その下で Credential Gateway と `serve` を起こす */
export const runHost = (options: HostOptions): Effect.Effect<never, StartupFailure, Scope.Scope> =>
  Effect.gen(function* () {
    const { entry, instance, log } = options
    const { settings, values, home, image, connectorImage } = yield* startupHead({
      ...entry,
      instance,
      keychain: options.keychain,
    })
    const ca = yield* ensureCa(caDir(home.path, instance)).pipe(
      Effect.mapError((e) => failure('ca', e.cause)),
    )
    const databases = yield* Layer.build(
      dbLayer(instanceDbPath(home.path, instance), 'check'),
    ).pipe(Effect.mapError((e) => failure('config', e)))
    const store = yield* Layer.build(storeLayer(home, entry.places, 'open')).pipe(
      Effect.mapError((e) => failure('credential', e)),
    )
    return yield* Effect.gen(function* () {
      yield* checkAgentConnections(home.path, instance, settings)
      const ports = yield* gatewayPorts
      const instanceDb = yield* InstanceDb
      const connectionStore = yield* ConnectionStore
      // 入口は Credential Gateway と一緒に起こすが、Connector Sandbox は Agent Sandbox と一緒に後から届く
      let connectorSandbox: ConnectorSandbox | undefined
      const connectors = makeConnectors(
        {
          start: (o) => connectorSandbox!.start(o),
          declare: (c) => connectorSandbox!.declare(c),
        },
        options.connectorLimits,
      )
      const asStores = <A, E>(e: Effect.Effect<A, E, ConnectionStore | InstanceDb>) =>
        Effect.runPromise(
          e.pipe(
            Effect.provideService(ConnectionStore, connectionStore),
            Effect.provideService(InstanceDb, instanceDb),
          ),
        )
      const assigned = (agent: string, name: string) =>
        asStores(
          Effect.gen(function* () {
            const connection = yield* findConnection({ name })
            if (!connection) return undefined
            const rows = yield* listAssignments
            return rows.some((r) => r.agent === agent && r.connectionId === connection.id)
              ? connection
              : undefined
          }),
        )
      const assignedAll = (agent: string) =>
        asStores(
          Effect.gen(function* () {
            const ids = new Set(
              (yield* listAssignments).filter((r) => r.agent === agent).map((r) => r.connectionId),
            )
            return (yield* listConnections).filter((c) => ids.has(c.id))
          }),
        )
      // 別のプロセスに置くと、ホストが死んだ後も古いトークンを通す。
      const gateway = yield* startCredentialGateway({
        port: 0,
        ca,
        ports,
        entrance: makeEntrance({ connectors, assigned, assignedAll, preview: preview({ ports }) }),
        ...(options.callTimeoutMs !== undefined && { callTimeoutMs: options.callTimeoutMs }),
        ...options.upstream,
        log,
      }).pipe(Effect.orDie)
      const wired = yield* options.sandbox({
        gatewayPort: gateway.port,
        ca,
        image,
        home,
        connectorImage,
      })
      connectorSandbox = wired.connectors
      const sandbox = wired.sandbox
      yield* serve({
        home: home.path,
        instance,
        settings,
        values,
        sandbox,
        credentialGateway: gateway,
        slackApiBase: options.slackApiBase,
        log,
      })
      return yield* Effect.never
    }).pipe(Effect.provideContext(databases), Effect.provideContext(store))
  })
