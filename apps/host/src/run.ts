import { mkdirSync, writeFileSync } from 'node:fs'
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
import { removeTree, type Start, tmpDir, workspaceDir } from './sessions.ts'
import { recordToolCalls } from './tool-calls.ts'

/** Kurumi Home ごとに分け、ほかの Home の Host が動かしている Run を消さない */
export const dockerLabel = (home: string) => `dev.kurumi.home=${home}`

export const sessionLabelKey = 'dev.kurumi.session'

export const sessionLabel = (sessionId: string) => `${sessionLabelKey}=${sessionId}`

export type RunInput = {
  readonly home: string
  readonly id: string
  readonly sessionId: string
  readonly prompt: string
  readonly projectsDir: string
  readonly start: Start
  readonly credentials: ReadonlyMap<HostPortKey, Credential>
  readonly deniedHosts: ReadonlySet<string>
  readonly plugins: readonly PluginUse[]
  readonly onEvent: (event: GatewayEvent) => void
  readonly onToolCalls: (update: (calls: readonly ToolCall[]) => readonly ToolCall[]) => void
  readonly onUuid: (uuid: string) => void
}

/** Run の準備で止まった理由。利用者に見せる文なので、そのまま Run の失敗の理由にする */
export class RunSetupError extends Error {}

/** Claude Code は、この日数より古い会話記録を起動のときに消すことがある */
const settings = { cleanupPeriodDays: 36_500 }

/** /cfg・/.codemode・HOME は Run ごとに作って消し、Agent が書いた設定を後の Run に残さない */
const runDirs = (home: string, id: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dir = join(tmpDir(home), 'runs', id)
      const dirs = {
        configDir: join(dir, 'cfg'),
        codemodeDir: join(dir, 'codemode'),
        homeDir: join(dir, 'home'),
      }
      for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 })
      mkdirSync(join(dirs.configDir, 'projects'), { mode: 0o700 })
      writeFileSync(join(dirs.configDir, 'settings.json'), JSON.stringify(settings))
      return { dir, dirs }
    }),
    ({ dir }) => Effect.promise(() => removeTree(dir)),
  )

/** 中断されても、作ったコンテナ・中継・ネットワーク・Credential Gateway・一時ディレクトリを消してから終わる */
export const executeRun = Effect.fn('executeRun')(function* (input: RunInput) {
  const [ca, image] = yield* Effect.all(
    [
      // 中断しても作り終えるまで待ち、CA を作る一時ディレクトリを消させてから Host を止める
      Effect.tryPromise(() => ensureCa(join(input.home, 'ca'))).pipe(Effect.uninterruptible),
      Effect.tryPromise(() => ensureImage()),
    ],
    { concurrency: 'unbounded' },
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
  const { dirs } = yield* runDirs(input.home, input.id)
  // 無い mount の元は docker run が作るので、Kurumi Home の持ち物で先に作る
  mkdirSync(input.projectsDir, { recursive: true, mode: 0o700 })
  writeCodemodeFiles(dirs, input.plugins, actions)
  const proxyToken = crypto.randomUUID()
  const gateway = yield* Effect.acquireRelease(
    Effect.tryPromise(() =>
      startCredentialGateway({
        ca,
        proxyToken,
        credentials: input.credentials,
        deniedHosts: input.deniedHosts,
        log: input.onEvent,
      }),
    ),
    (g) => Effect.sync(g.stop),
  )
  const spec: SandboxSpec = {
    name: `kurumi-${input.id}`,
    label: dockerLabel(input.home),
    sessionLabel: sessionLabel(input.sessionId),
    image,
    user: `${process.getuid!()}:${process.getgid!()}`,
    ...dirs,
    workspaceDir: workspaceDir(input.home),
    projectsDir: input.projectsDir,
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
      input.start,
      (m) => {
        // サブエージェントの発言は別の会話記録に書かれる
        if (m.type === 'assistant' && m.parent_tool_use_id === null) input.onUuid(m.uuid)
        input.onToolCalls((calls) => recordToolCalls(calls, m, Date.now(), proxyToken))
      },
      signal,
    ),
  )
}, Effect.scoped)
