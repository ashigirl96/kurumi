import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { ensureImage } from '@kurumi/agent/image'
import {
  agentLabel,
  createSandbox,
  dockerLabel,
  gatewaySocket,
  type Sandbox,
  type SandboxBase,
  type SandboxSpec,
} from '@kurumi/agent/sandbox'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import {
  type GatewayEvent,
  type GatewayOptions,
  startCredentialGateway,
} from '@kurumi/credential-gateway/gateway'
import { Effect } from 'effect'

import {
  agentHomeDir,
  caDir,
  codemodeDir,
  instructionsDir,
  runTmpDir,
  removeTree,
  tmpDir,
} from '../home.ts'
import type { RunSetupError } from './service.ts'

export type SandboxBuild = {
  readonly agentId: string
  readonly id: string
  readonly prepare: Effect.Effect<void, RunSetupError>
  readonly gateway: Pick<
    GatewayOptions,
    'credentials' | 'upstreams' | 'deniedHosts' | 'refusedInternalApi'
  > & {
    readonly log: (event: GatewayEvent) => void
  }
  readonly spec: (base: SandboxBase) => SandboxSpec
  readonly onRemoved?: (removed: boolean) => void
}

const tmpDirs = (home: string, id: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dir = runTmpDir(home, id)
      const gatewaySocketDir = join(dir, 'gateway')
      mkdirSync(gatewaySocketDir, { recursive: true, mode: 0o700 })
      return { dir, gatewaySocketDir }
    }),
    ({ dir }) => Effect.promise(() => removeTree(dir)),
  )

export const buildAgentSandbox = Effect.fnUntraced(function* (home: string, build: SandboxBuild) {
  const [ca, image] = yield* Effect.all(
    [
      // 中断しても作り終えるまで待ち、CA を作る一時ディレクトリを消させてから Host を止める
      Effect.tryPromise(() => ensureCa(caDir(home), tmpDir(home))).pipe(Effect.uninterruptible),
      Effect.tryPromise(() => ensureImage()),
    ],
    { concurrency: 'unbounded' },
  )
  const { gatewaySocketDir } = yield* tmpDirs(home, build.id)
  yield* build.prepare
  const proxyToken = crypto.randomUUID()
  yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      startCredentialGateway({
        ca,
        tmpDir: tmpDir(home),
        proxyToken,
        socketPath: gatewaySocket(gatewaySocketDir),
        ...build.gateway,
      }),
    ),
    (g) => Effect.sync(g.stop),
  )
  const spec = build.spec({
    name: `kurumi-${build.id}`,
    label: dockerLabel(home),
    agentLabel: agentLabel(build.agentId),
    image,
    user: `${process.getuid!()}:${process.getgid!()}`,
    gatewaySocketDir,
    codemodeDir: codemodeDir(home),
    instructionsDir: instructionsDir(home),
    agentHomeDir: agentHomeDir(home, build.agentId),
    caBundlePath: ca.bundlePath,
    proxyToken,
  })
  const sandbox: Sandbox = yield* Effect.acquireRelease(
    Effect.sync(() => createSandbox(spec)),
    (s) =>
      Effect.promise(s.remove).pipe(
        Effect.flatMap((removed) => Effect.sync(() => build.onRemoved?.(removed))),
      ),
  )
  return { sandbox, proxyToken }
})
