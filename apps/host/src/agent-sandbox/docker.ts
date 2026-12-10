import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { makeInbox, runAgent, userMessage } from '@kurumi/agent/agent'
import { ensureImage, readActions } from '@kurumi/agent/image'
import {
  createSandbox,
  dockerLabel,
  gatewaySocket,
  labelValues,
  removeLabeledContainers,
  type SandboxSpec,
  sessionLabel,
  sessionLabelKey,
} from '@kurumi/agent/sandbox'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import type { ToolCall } from '@kurumi/host-api'
import { Clock, Effect, Layer } from 'effect'

import {
  agentHomeDir,
  caDir,
  codemodeDir,
  instructionsDir,
  prepareAgentHome,
  projectsDir,
  removeTree,
  runTmpDir,
  sessionWorkspaceDir,
  tmpDir,
} from '../home.ts'
import { internalConnection, internalHost, runTagHeader } from '../internal-api.ts'
import {
  type AgentReply,
  AgentSandbox,
  type AgentRun,
  RunSetupError,
  SandboxUnavailable,
} from './service.ts'
import { recordToolCalls } from './tool-calls.ts'
import { startOf, unreadOf } from './transcript.ts'

/** Agent が書いた設定を後の Run に残さないよう、Run ごとに作って消す */
const runDirs = (home: string, id: string) =>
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

export const replyOf = (result: SDKResultMessage): AgentReply => {
  const ok = result.subtype === 'success' && !result.is_error
  return {
    ok,
    error: ok
      ? undefined
      : result.subtype === 'success'
        ? (result.terminal_reason ?? 'error')
        : result.subtype,
    text: result.subtype === 'success' ? result.result : result.errors.join('\n'),
    answered:
      result.user_message_uuids ??
      (result.user_message_uuid === undefined ? [] : [result.user_message_uuid]),
  }
}

/** 停止で中断された result は、Agent の答えではない */
export const replyToReport = (result: SDKResultMessage, stopped: boolean): AgentReply | undefined =>
  stopped && result.subtype === 'error_during_execution' ? undefined : replyOf(result)

/** 止めたコンテナは、流した発言を会話記録に書き終えていないことがあるので、前の Run の uuid で始め方を決めさせる */
export const resumeOf = (stopping: boolean, uuid: string | undefined) =>
  stopping ? undefined : uuid

export const unreadAfter = async (
  state: { readonly spawned: boolean; readonly sandboxGone: boolean },
  promptIds: readonly string[],
  fromTranscript: () => Promise<ReadonlySet<string>>,
): Promise<ReadonlySet<string>> =>
  !state.spawned
    ? new Set(promptIds)
    : !state.sandboxGone
      ? new Set<string>()
      : await fromTranscript()

const unavailable = (cause: unknown) => new SandboxUnavailable({ cause })

const startAgentRun = (
  home: string,
  request: Parameters<(typeof AgentSandbox)['Service']['start']>[0],
): AgentRun => {
  const { runId, sessionId, report } = request
  const inbox = makeInbox()
  for (const p of request.prompts) inbox.push(userMessage(p.id, p.text))
  const promptIds = request.prompts.map((p) => p.id)
  let ended = false
  let agentEnded = false
  let stopping = false
  let spawned = false
  let sandboxGone = false
  let interruptAgent: (() => Promise<boolean>) | undefined
  let uuid: string | undefined
  const end = () => {
    ended = true
    inbox.end()
  }
  const run: AgentRun['run'] = (setup) =>
    Effect.gen(function* () {
      const projects = projectsDir(home, sessionId)
      const start = yield* Effect.promise(() => startOf(projects, sessionId, setup.resume)).pipe(
        Effect.flatMap((s) =>
          s === undefined
            ? Effect.fail(
                new RunSetupError(
                  `the conversation transcript is lost, so the agent would not know the earlier conversation of session ${sessionId}`,
                ),
              )
            : Effect.succeed(s),
        ),
      )
      yield* setup.prepare
      const [ca, image] = yield* Effect.all(
        [
          // 中断しても作り終えるまで待ち、CA を作る一時ディレクトリを消させてから Host を止める
          Effect.tryPromise(() => ensureCa(caDir(home), tmpDir(home))).pipe(Effect.uninterruptible),
          Effect.tryPromise(() => ensureImage()),
        ],
        { concurrency: 'unbounded' },
      )
      const { dirs } = yield* runDirs(home, runId)
      // 無い mount の元は docker run が作るので、Kurumi Home の持ち物で先に作る
      mkdirSync(projects, { recursive: true, mode: 0o700 })
      yield* Effect.try({
        try: () => prepareAgentHome(home, sessionId),
        catch: (e) => new RunSetupError(e instanceof Error ? e.message : String(e)),
      })
      const clock = yield* Clock.Clock
      const proxyToken = crypto.randomUUID()
      const { url, tag } = setup.internalApi
      const socketPath = gatewaySocket(dirs.gatewaySocketDir)
      yield* Effect.acquireRelease(
        Effect.tryPromise(() =>
          startCredentialGateway({
            ca,
            tmpDir: tmpDir(home),
            proxyToken,
            socketPath,
            credentials: new Map(setup.credentials).set(internalHost, {
              connection: internalConnection,
              attach: { kind: 'header', header: runTagHeader, prefix: '' },
              secret: tag,
            }),
            upstreams: { [internalHost]: url },
            deniedHosts: setup.deniedHosts,
            log: (event) => report({ _tag: 'Event', event }),
          }),
        ),
        (g) => Effect.sync(g.stop),
      )
      const spec: SandboxSpec = {
        name: `kurumi-${runId}`,
        label: dockerLabel(home),
        sessionLabel: sessionLabel(sessionId),
        image,
        user: `${process.getuid!()}:${process.getgid!()}`,
        ...dirs,
        codemodeDir: codemodeDir(home),
        instructionsDir: instructionsDir(home),
        agentHomeDir: agentHomeDir(home),
        sessionWorkspaceDir: sessionWorkspaceDir(home, sessionId),
        projectsDir: projects,
        caBundlePath: ca.bundlePath,
        proxyToken,
      }
      const sandbox = yield* Effect.acquireRelease(
        Effect.sync(() => createSandbox(spec)),
        (s) =>
          Effect.promise(s.remove).pipe(
            Effect.flatMap((removed) =>
              removed ? Effect.sync(() => (sandboxGone = true)) : Effect.void,
            ),
          ),
      )
      let calls: readonly ToolCall[] = []
      yield* Effect.tryPromise({
        try: (signal) =>
          runAgent(
            sandbox,
            inbox,
            start,
            (m: SDKMessage) => {
              // サブエージェントの発言は別の会話記録に書かれる
              if (m.type === 'assistant' && m.parent_tool_use_id === null) uuid = m.uuid
              const next = recordToolCalls(calls, m, clock.currentTimeMillisUnsafe(), proxyToken)
              if (next !== calls) {
                calls = next
                report({ _tag: 'ToolCalls', toolCalls: calls })
              }
              if (m.type !== 'result') return
              const reply = replyToReport(m, stopping || signal.aborted)
              if (reply !== undefined) report({ _tag: 'Reply', reply })
            },
            {
              signal,
              onSpawn: () => {
                spawned = true
              },
              onInterrupt: (interrupt) => {
                interruptAgent = interrupt
              },
            },
          ),
        catch: (e) => {
          const failure = sandbox.setupFailure()
          return failure === undefined ? e : new RunSetupError(failure)
        },
      })
    }).pipe(
      // CLI が終わった時点で Message の受け付けを締め、Agent Sandbox の片付けの間に来た Message は次の Run に回す
      Effect.ensuring(
        Effect.sync(() => {
          agentEnded = true
        }),
      ),
      Effect.scoped,
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          stopping = true
        }),
      ),
    )
  return {
    send: (prompt) => {
      promptIds.push(prompt.id)
      inbox.push(userMessage(prompt.id, prompt.text, 'next'))
    },
    end,
    reading: () => !ended && !agentEnded,
    interrupt: Effect.suspend(() => {
      stopping = true
      return Effect.tryPromise(() => interruptAgent?.() ?? Promise.resolve(false)).pipe(
        Effect.orElseSucceed(() => false),
      )
    }),
    run,
    outcome: Effect.promise(async () => ({
      resume: resumeOf(stopping, uuid),
      unread: await unreadAfter({ spawned, sandboxGone }, promptIds, () =>
        unreadOf(projectsDir(home, sessionId), sessionId, promptIds),
      ),
    })),
  }
}

export const dockerSandboxLayer = (home: string) =>
  Layer.succeed(
    AgentSandbox,
    AgentSandbox.of({
      start: (request) => startAgentRun(home, request),
      leftovers: Effect.tryPromise({
        try: () => labelValues([dockerLabel(home)], sessionLabelKey),
        catch: unavailable,
      }),
      clear: (sessionId) =>
        Effect.tryPromise({
          try: () =>
            removeLabeledContainers(
              sessionId === undefined
                ? [dockerLabel(home)]
                : [dockerLabel(home), sessionLabel(sessionId)],
            ),
          catch: unavailable,
        }),
      unread: (sessionId, ids) =>
        Effect.promise(() => unreadOf(projectsDir(home, sessionId), sessionId, ids)),
      actions: Effect.tryPromise({
        try: async () => readActions(await ensureImage()),
        catch: (e) => e,
      }),
    }),
  )
