import type { Sandbox } from '@kurumi/agent-runtime/sandbox'
import { type CaFiles, ensureCa } from '@kurumi/credential-gateway/ca'
import { type UpstreamOverrides, startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import { Effect, Layer, type Scope } from 'effect'

import { storeLayer } from './connection-store.ts'
import type { Keychain } from './credentials/keychain.ts'
import { dbLayer } from './db.ts'
import { type StartupFailure, failure } from './exit-codes.ts'
import { gatewayPorts } from './gateway-ports.ts'
import type { KurumiHome, Origin, Places } from './home.ts'
import { caDir, instanceDbPath } from './paths.ts'
import { serve } from './serve.ts'
import { startupHead } from './startup.ts'

export type HostOptions = {
  readonly entry: { readonly origin: Origin; readonly places: Places; readonly homePath: string }
  readonly instance: string
  /** モデル・GitHub・Slack の値は、#112 と #113 までは鍵束から読む */
  readonly keychain: Keychain
  /** `main.ts` は本物の Docker と中継を、試験の fixture は偽の Agent Sandbox を渡す */
  readonly sandbox: (wire: {
    readonly gatewayPort: number
    readonly ca: CaFiles
    readonly image: string
    readonly home: KurumiHome
  }) => Effect.Effect<Sandbox, StartupFailure, Scope.Scope>
  /** 試験だけが渡す。本番の入口（`main.ts`）は渡さない */
  readonly upstream?: UpstreamOverrides
  readonly slackApiBase: string
  readonly log: (entry: object) => void
}

/** Instance の DB の確かめ（`startupHead`）の後で、DB と保管を 1 回だけ開き、その下で Credential Gateway と `serve` を起こす */
export const runHost = (options: HostOptions): Effect.Effect<never, StartupFailure, Scope.Scope> =>
  Effect.gen(function* () {
    const { entry, instance, log } = options
    const { settings, values, home, image } = yield* startupHead({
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
      const ports = yield* gatewayPorts(log)
      // 別のプロセスに置くと、ホストが死んだ後も古いトークンを通す。
      const gateway = yield* startCredentialGateway({
        port: 0,
        ca,
        credentials: new Map(
          Object.entries(values).map(([agent, v]) => [
            agent,
            { model: v.modelToken, github: v.githubPat },
          ]),
        ),
        ports,
        ...options.upstream,
        log,
      }).pipe(Effect.orDie)
      const sandbox = yield* options.sandbox({ gatewayPort: gateway.port, ca, image, home })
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
