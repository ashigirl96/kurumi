import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { ensureImage } from '@kurumi/agent/image'
import {
  createSandbox,
  dockerLabel,
  gatewaySocket,
  type Sandbox,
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

type SandboxBase = Omit<SandboxSpec, 'sessionLabel' | 'projectsDir' | 'sessionWorkspaceDir'>

export type SandboxBuild = {
  /** コンテナ名 `kurumi-<id>` と、作業用ディレクトリの名前になる */
  readonly id: string
  /** 作業用ディレクトリを作った後、Credential Gateway を起こす前に、Agent Sandbox が mount する Host のファイルを用意する */
  readonly prepare: Effect.Effect<void, RunSetupError>
  readonly gateway: Pick<GatewayOptions, 'credentials' | 'upstreams' | 'deniedHosts'> & {
    readonly log: (event: GatewayEvent) => void
  }
  readonly spec: (base: SandboxBase) => SandboxSpec
  /** コンテナを名前で消した後に呼ぶ。消せたかを渡す */
  readonly onRemoved?: (removed: boolean) => void
}

/** Agent が書いた設定を後の Run に残さないよう、Run ごとに作って消す */
const tmpDirs = (home: string, id: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dir = runTmpDir(home, id)
      const dirs = {
        configDir: join(dir, 'cfg'),
        gatewaySocketDir: join(dir, 'gateway'),
      }
      for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 })
      return { dir, dirs }
    }),
    ({ dir }) => Effect.promise(() => removeTree(dir)),
  )

/** 消す順は、コンテナを名前で消してから Credential Gateway を止め、作業用ディレクトリを消す */
export const buildAgentSandbox = Effect.fnUntraced(function* (home: string, build: SandboxBuild) {
  const [ca, image] = yield* Effect.all(
    [
      // 中断しても作り終えるまで待ち、CA を作る一時ディレクトリを消させてから Host を止める
      Effect.tryPromise(() => ensureCa(caDir(home), tmpDir(home))).pipe(Effect.uninterruptible),
      Effect.tryPromise(() => ensureImage()),
    ],
    { concurrency: 'unbounded' },
  )
  const { dirs } = yield* tmpDirs(home, build.id)
  yield* build.prepare
  const proxyToken = crypto.randomUUID()
  yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      startCredentialGateway({
        ca,
        tmpDir: tmpDir(home),
        proxyToken,
        socketPath: gatewaySocket(dirs.gatewaySocketDir),
        ...build.gateway,
      }),
    ),
    (g) => Effect.sync(g.stop),
  )
  const spec = build.spec({
    name: `kurumi-${build.id}`,
    label: dockerLabel(home),
    image,
    user: `${process.getuid!()}:${process.getgid!()}`,
    ...dirs,
    codemodeDir: codemodeDir(home),
    instructionsDir: instructionsDir(home),
    agentHomeDir: agentHomeDir(home),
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
