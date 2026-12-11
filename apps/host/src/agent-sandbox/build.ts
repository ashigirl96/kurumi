import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { actionGuideMountPath, ensureImage } from '@kurumi/agent/image'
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

import { writeCodemodeDir } from '../codemode.ts'
import { agentHomeDir, caDir, instructionsDir, runTmpDir, removeTree, tmpDir } from '../home.ts'
import { RunSetupError } from './service.ts'

export type SandboxBuild = {
  readonly agentId: string
  readonly id: string
  readonly prepare: Effect.Effect<void, RunSetupError>
  /** この Agent Sandbox だけの Codemode の設定 */
  readonly codemodeConfig: string
  /** この Run だけの Action の案内。Shell には渡さない */
  readonly actionGuide: string | undefined
  readonly gateway: Pick<
    GatewayOptions,
    'credentials' | 'upstreams' | 'deniedHosts' | 'refusedInternalApi' | 'revoked'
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
  const { dir, gatewaySocketDir } = yield* tmpDirs(home, build.id)
  const codemodeDir = join(dir, 'codemode')
  const actionGuide =
    build.actionGuide === undefined ? undefined : join(dir, basename(actionGuideMountPath))
  yield* Effect.try({
    try: () => {
      writeCodemodeDir(codemodeDir, build.codemodeConfig)
      if (actionGuide !== undefined) writeFileSync(actionGuide, build.actionGuide!)
    },
    catch: (e) =>
      new RunSetupError(
        `could not write the Codemode config and the Action guide: ${e instanceof Error ? e.message : String(e)}`,
      ),
  })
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
    codemodeDir,
    actionGuide,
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
