import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { type AgentHooks, type Inbox, runAgent } from '@kurumi/agent/agent'
import { ensureImage } from '@kurumi/agent/image'
import {
  createSandbox,
  gatewaySocket,
  removeSandbox,
  type SandboxSpec,
} from '@kurumi/agent/sandbox'
import type { Credential, HostPortKey } from '@kurumi/connections/model'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { type GatewayEvent, startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import type { ToolCall } from '@kurumi/host-api'
import { Effect } from 'effect'

import { caDir, codemodeDir, instructionsDir, removeTree, runTmpDir, workDir } from '../home.ts'
import {
  type Access,
  internalConnection,
  internalHost,
  type RunTags,
  runTagHeader,
} from '../internal-api.ts'
import type { Start } from '../transcript.ts'
import { recordToolCalls } from './tool-calls.ts'

/** Kurumi Home ごとに分け、ほかの Home の Host が動かしている Run を消さない */
export const dockerLabel = (home: string) => `dev.kurumi.home=${home}`

export const sessionLabelKey = 'dev.kurumi.session'

export const sessionLabel = (sessionId: string) => `${sessionLabelKey}=${sessionId}`

export type RunInput = {
  readonly home: string
  readonly id: string
  readonly sessionId: string
  readonly inbox: Inbox
  readonly projectsDir: string
  readonly start: Start
  readonly credentials: ReadonlyMap<HostPortKey, Credential>
  readonly deniedHosts: ReadonlySet<string>
  readonly internalApi: { readonly url: string; readonly tags: RunTags; readonly access: Access }
  readonly onEvent: (event: GatewayEvent) => void
  readonly onToolCalls: (update: (calls: readonly ToolCall[]) => readonly ToolCall[]) => void
  readonly onUuid: (uuid: string) => void
  readonly onResult: (result: SDKResultMessage) => void
  readonly onSpawn: NonNullable<AgentHooks['onSpawn']>
  readonly onAgentEnd: () => void
  readonly onSandboxGone: () => void
  readonly onInterrupt: NonNullable<AgentHooks['onInterrupt']>
}

/** Run の準備で止まった理由。利用者に見せる文なので、そのまま Run の失敗の理由にする */
export class RunSetupError extends Error {}

/** Agent が書いた設定を後の Run に残さないよう、Run ごとに作って消す */
const runDirs = (home: string, id: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dir = runTmpDir(home, id)
      const dirs = {
        configDir: join(dir, 'cfg'),
        homeDir: join(dir, 'home'),
        gatewaySocketDir: join(dir, 'gateway'),
      }
      for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 })
      mkdirSync(join(dirs.configDir, 'projects'), { mode: 0o700 })
      return { dir, dirs }
    }),
    ({ dir }) => Effect.promise(() => removeTree(dir)),
  )

export const executeRun = Effect.fn('executeRun')(
  function* (input: RunInput) {
    const [ca, image] = yield* Effect.all(
      [
        // 中断しても作り終えるまで待ち、CA を作る一時ディレクトリを消させてから Host を止める
        Effect.tryPromise(() => ensureCa(caDir(input.home))).pipe(Effect.uninterruptible),
        Effect.tryPromise(() => ensureImage()),
      ],
      { concurrency: 'unbounded' },
    )
    const { dirs } = yield* runDirs(input.home, input.id)
    // 無い mount の元は docker run が作るので、Kurumi Home の持ち物で先に作る
    mkdirSync(input.projectsDir, { recursive: true, mode: 0o700 })
    const proxyToken = crypto.randomUUID()
    const { url, tags, access } = input.internalApi
    const runTag = yield* Effect.acquireRelease(
      Effect.sync(() => tags.issue(access)),
      (tag) => Effect.sync(() => tags.revoke(tag)),
    )
    const socketPath = gatewaySocket(dirs.gatewaySocketDir)
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          startCredentialGateway({
            ca,
            proxyToken,
            socketPath,
            credentials: new Map(input.credentials).set(internalHost, {
              connection: internalConnection,
              attach: { kind: 'header', header: runTagHeader, prefix: '' },
              secret: runTag,
            }),
            upstreams: { [internalHost]: url },
            deniedHosts: input.deniedHosts,
            log: input.onEvent,
          }),
        catch: (e) =>
          new RunSetupError(
            `the Credential Gateway could not listen on its Unix socket ${socketPath}: ${e instanceof Error ? e.message : String(e)}`,
          ),
      }),
      (g) => Effect.sync(g.stop),
    )
    const spec: SandboxSpec = {
      name: `kurumi-${input.id}`,
      label: dockerLabel(input.home),
      sessionLabel: sessionLabel(input.sessionId),
      image,
      user: `${process.getuid!()}:${process.getgid!()}`,
      ...dirs,
      codemodeDir: codemodeDir(input.home),
      instructionsDir: instructionsDir(input.home),
      workDir: workDir(input.home),
      projectsDir: input.projectsDir,
      caBundlePath: ca.bundlePath,
      proxyToken,
    }
    let gatewayUnreachable = false
    const sandbox = createSandbox(spec, () => {
      gatewayUnreachable = true
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => removeSandbox(spec)).pipe(
        Effect.flatMap((removed) => (removed ? Effect.sync(input.onSandboxGone) : Effect.void)),
      ),
    )
    yield* Effect.tryPromise({
      try: (signal) =>
        runAgent(
          sandbox,
          input.inbox,
          input.start,
          (m) => {
            // サブエージェントの発言は別の会話記録に書かれる
            if (m.type === 'assistant' && m.parent_tool_use_id === null) input.onUuid(m.uuid)
            input.onToolCalls((calls) => recordToolCalls(calls, m, Date.now(), proxyToken))
            if (m.type === 'result') input.onResult(m)
          },
          { signal, onSpawn: input.onSpawn, onInterrupt: input.onInterrupt },
        ),
      catch: (e) =>
        gatewayUnreachable
          ? new RunSetupError(
              'the agent sandbox could not reach the Credential Gateway through its Unix socket; see the Host log for the cause',
            )
          : e,
    })
  },
  (run, input) => Effect.ensuring(run, Effect.sync(input.onAgentEnd)),
  Effect.scoped,
)
