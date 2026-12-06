import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { runAgent } from '@kurumi/agent/agent'
import { ensureImage, readActions } from '@kurumi/agent/image'
import { openSandbox, removeSandbox, type SandboxSpec } from '@kurumi/agent/sandbox'
import type { Credential, HostPortKey } from '@kurumi/connections/model'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { type GatewayEvent, startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import type { ToolCall } from '@kurumi/host-api'
import { Effect } from 'effect'

import { type PluginUse, writeCodemodeFiles } from './codemode.ts'
import { recordToolCalls } from './tool-calls.ts'

/** Kurumi Home ごとに分け、ほかの Home の Host が動かしている Run を消さない */
export const dockerLabel = (home: string) => `dev.kurumi.home=${home}`

export const runDirs = (home: string, id: string) => {
  const dir = join(home, 'runs', id)
  return {
    configDir: join(dir, 'cfg'),
    codemodeDir: join(dir, 'codemode'),
    workspaceDir: join(dir, 'work'),
    homeDir: join(dir, 'home'),
  }
}

export type RunInput = {
  readonly home: string
  readonly id: string
  readonly prompt: string
  readonly credentials: ReadonlyMap<HostPortKey, Credential>
  readonly plugins: readonly PluginUse[]
  readonly onEvent: (event: GatewayEvent) => void
  readonly onToolCalls: (update: (calls: readonly ToolCall[]) => readonly ToolCall[]) => void
}

/** Run の準備で止まった理由。利用者に見せる文なので、そのまま Run の失敗の理由にする */
export class RunSetupError extends Error {}

/** 中断されても、作ったコンテナ・中継・ネットワーク・Credential Gateway を消してから終わる */
export const executeRun = Effect.fn('executeRun')(function* (input: RunInput) {
  const [ca, image] = yield* Effect.tryPromise(() =>
    Promise.all([ensureCa(join(input.home, 'ca')), ensureImage()]),
  )
  // Plugin を持つ Connection を名指さない Run は、一覧を取りに行かない（取れなくても影響しない）
  const actions =
    input.plugins.length === 0
      ? []
      : yield* Effect.tryPromise({
          try: () => readActions(image),
          catch: (e) =>
            new RunSetupError(
              `the Action list is unavailable: ${e instanceof Error ? e.message : String(e)}`,
            ),
        })
  const dirs = runDirs(input.home, input.id)
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 })
  writeCodemodeFiles(dirs, input.plugins, actions)
  const proxyToken = crypto.randomUUID()
  const gateway = yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      startCredentialGateway({
        ca,
        proxyToken,
        credentials: input.credentials,
        log: input.onEvent,
      }),
    ),
    (g) => Effect.sync(g.stop),
  )
  const spec: SandboxSpec = {
    name: `kurumi-${input.id}`,
    label: dockerLabel(input.home),
    image,
    user: `${process.getuid!()}:${process.getgid!()}`,
    ...dirs,
    caBundlePath: ca.bundlePath,
    gatewayPort: gateway.port,
    proxyToken,
  }
  const sandbox = yield* Effect.acquireRelease(
    Effect.tryPromise(() => openSandbox(spec)),
    () => Effect.promise(() => removeSandbox(spec)),
  )
  return yield* Effect.tryPromise((signal) =>
    runAgent(
      sandbox,
      input.prompt,
      (m) => input.onToolCalls((calls) => recordToolCalls(calls, m, Date.now(), proxyToken)),
      signal,
    ),
  )
}, Effect.scoped)
