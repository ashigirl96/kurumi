import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'

import { type SDKUserMessage, type SpawnedProcess, query } from '@anthropic-ai/claude-agent-sdk'
import { Effect } from 'effect'
import { z } from 'zod'

import type { Sandbox, TurnSandbox } from '../sandbox/agent-sandbox.ts'
import { dockerClientEnv, dockerRunArgs, dockerSandbox } from '../sandbox/agent-sandbox.ts'
import { harness } from '../testing/harness.ts'
import type { Policy } from '../turn/gate.ts'
import { type RealStack, realAgent, realGit } from './stack.ts'

const execFileAsync = promisify(execFile)

export const realChecksEnabled = process.env['KURUMI_REAL_CHECKS'] === '1'

export const realRelayName = 'kurumi-real-relay'

export const killRelayName = 'kurumi-real-kill-relay'

/** 利用者の本物のコンテナを、`sweep` が巻き込まないようにする専用のラベル */
export const realLabel = 'kurumi.agent=real-checks'

export const killLabel = 'kurumi.agent=real-checks-kill'

export const Line = z.looseObject({
  type: z.string().optional(),
  subtype: z.string().optional(),
  state: z.string().optional(),
  command_uuid: z.string().optional(),
  result: z.string().optional(),
  is_error: z.boolean().optional(),
  local_command_outcome: z.unknown().optional(),
  terminal_reason: z.string().optional(),
  message: z.looseObject({ content: z.unknown() }).optional(),
})
export type Line = z.infer<typeof Line>

export type TurnDirs = Omit<TurnSandbox, 'name' | 'token' | 'git'>

export const scratchDirs = () => {
  const root = mkdtempSync(join(tmpdir(), 'kurumi-real-'))
  const dirs = {
    configDir: join(root, 'cfg'),
    workspaceDir: join(root, 'work'),
    homeDir: join(root, 'home'),
    agentConfigDir: join(root, 'agent-config'),
    attachmentsDir: join(root, 'attachments'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir)
  return { root, ...dirs }
}

const ToolUseBlocks = z.array(z.looseObject({ type: z.string(), id: z.string().optional() }))

export const toolUseIds = (lines: readonly Line[]) =>
  lines
    .filter((l) => l.type === 'assistant')
    .flatMap((l) => ToolUseBlocks.safeParse(l.message?.content).data ?? [])
    .filter((b) => b.type === 'tool_use')
    .flatMap((b) => (b.id === undefined ? [] : [b.id]))

export const toolUseNames = (lines: readonly Line[]) =>
  lines
    .filter((l) => l.type === 'assistant')
    .flatMap((l) => ToolUseBlocks.safeParse(l.message?.content).data ?? [])
    .filter((b) => b.type === 'tool_use')
    .flatMap((b) => (typeof b['name'] === 'string' ? [b['name']] : []))

/** CLI が stdout に出した行を、SDK に渡しながら控える。Runtime から見える動きは変えない */
export const tappedSandbox = (inner: Sandbox) => {
  const lines: Line[] = []
  const sandbox: Sandbox = {
    ...inner,
    spawn: (turn, options) => {
      const child = inner.spawn(turn, options)
      const stdout = new PassThrough()
      let rest = ''
      child.stdout.on('data', (chunk: Buffer | string) => {
        rest += chunk.toString()
        const complete = rest.split('\n')
        rest = complete.pop() ?? ''
        for (const raw of complete) {
          try {
            const parsed = Line.safeParse(JSON.parse(raw))
            if (parsed.success) lines.push(parsed.data)
          } catch {
            // JSON でない行は控えない
          }
        }
      })
      child.stdout.pipe(stdout)
      return {
        stdin: child.stdin,
        stdout,
        get killed() {
          return child.killed
        },
        get exitCode() {
          return child.exitCode
        },
        kill: (signal) => child.kill(signal),
        on: child.on.bind(child),
        once: child.once.bind(child),
        off: child.off.bind(child),
      } satisfies SpawnedProcess
    },
  }
  return { sandbox, lines }
}

/** 本物の Docker と haiku で動く Runtime の道具。`testing/harness.ts` の組み立てに、控えつきの Sandbox を渡す */
export const realHarness = (
  stack: RealStack,
  extraEnv: () => Record<string, string> = () => ({}),
  policy?: Policy,
) => {
  const docker = dockerSandbox(stack.dockerConfig)
  // containerEnv は許可した変数だけを渡すので、確認で足したい変数は docker run の引数に直接足す。
  const withEnv: Sandbox = {
    ...docker,
    spawn: (turn, options) => {
      const args = dockerRunArgs(stack.dockerConfig, turn, options)
      const at = args.indexOf(stack.dockerConfig.image)
      const extra = Object.entries(extraEnv()).flatMap(([k, v]) => ['-e', `${k}=${v}`])
      return spawn('docker', [...args.slice(0, at), ...extra, ...args.slice(at)], {
        env: dockerClientEnv(stack.dockerConfig, turn, options),
        stdio: ['pipe', 'pipe', 'inherit'],
        signal: options.signal,
      })
    },
  }
  const { sandbox, lines } = tappedSandbox(withEnv)
  return {
    ...harness(() => ({ first: { steps: [] } }), {
      sandbox,
      agentName: realAgent,
      agent: { model: 'haiku', git: realGit },
      credentialGateway: stack.gateway,
      ...(policy === undefined ? {} : { policy }),
    }),
    lines,
  }
}

export const until = <R>(
  what: string,
  check: Effect.Effect<boolean, unknown, R>,
  timeoutMs = 120_000,
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (yield* check) return
      if (Date.now() > deadline) yield* Effect.die(new Error(`timed out: ${what}`))
      yield* Effect.sleep('200 millis')
    }
  })

export const docker = async (...args: string[]) =>
  (await execFileAsync('docker', args)).stdout.trim()

export const agentNetworks = (label = realLabel) =>
  docker('network', 'ls', '-q', '--filter', `label=${label}`).then((out) =>
    out.split('\n').filter(Boolean),
  )

export const agentContainers = (label = realLabel) =>
  docker('ps', '-aq', '--filter', `label=${label}`).then((out) => out.split('\n').filter(Boolean))

/** Runtime を通さずに、本物のコンテナで 1 つの質問に答えさせる。Runtime の設定では試せない `settingSources` の対照に使う */
export const askDirectly = async (
  stack: RealStack,
  sandbox: Sandbox,
  dirs: TurnDirs,
  prompt: string,
  options: {
    settingSources?: ('user' | 'project' | 'local')[]
    clientComposed?: true
    resume?: string
    plugins?: { type: 'local'; path: string }[]
  } = {},
) => {
  const turn = {
    name: `kurumi-real-control-${crypto.randomUUID()}`,
    ...dirs,
    token: `kurumi-fake-${crypto.randomUUID()}`,
    git: realGit,
  }
  const message: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content: prompt },
    parent_tool_use_id: null,
    ...(options.clientComposed ? { client_composed: true } : {}),
  }
  let q: ReturnType<typeof query> | undefined
  try {
    await Effect.runPromise(
      stack.gateway
        .register({ token: turn.token, turnId: 0, agent: realAgent })
        .pipe(Effect.andThen(sandbox.createNetwork(turn))),
    )
    q = query({
      prompt: (async function* () {
        yield message
        await new Promise(() => {})
      })(),
      options: {
        cwd: '/work',
        model: 'haiku',
        settingSources: options.settingSources ?? [],
        ...(options.resume === undefined ? {} : { resume: options.resume }),
        ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        spawnClaudeCodeProcess: (spawnOptions) => sandbox.spawn(turn, spawnOptions),
      },
    })
    for await (const output of q) if (output.type === 'result') return output
  } finally {
    q?.close()
    await Effect.runPromise(
      stack.gateway.revoke(turn.token).pipe(Effect.andThen(sandbox.dispose(turn))),
    )
  }
  throw new Error('the CLI ended without a result')
}

export const runInContainer = async (
  stack: RealStack,
  dirs: TurnDirs,
  command: string[],
  timeoutMs = 180_000,
) => {
  const sandbox = dockerSandbox(stack.dockerConfig)
  const turn = {
    name: `kurumi-real-exec-${crypto.randomUUID()}`,
    ...dirs,
    token: `kurumi-fake-${crypto.randomUUID()}`,
    git: realGit,
  }
  const options = { command: 'claude', args: [], env: {}, signal: new AbortController().signal }
  try {
    await Effect.runPromise(
      stack.gateway
        .register({ token: turn.token, turnId: 0, agent: realAgent })
        .pipe(Effect.andThen(sandbox.createNetwork(turn))),
    )
    const child = Bun.spawn(
      ['docker', ...dockerRunArgs(stack.dockerConfig, turn, options).slice(0, -1), ...command],
      {
        env: dockerClientEnv(stack.dockerConfig, turn, options),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const timer = setTimeout(() => child.kill(), timeoutMs)
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(timer)
    return { code, stdout, stderr }
  } finally {
    await Effect.runPromise(
      stack.gateway.revoke(turn.token).pipe(Effect.andThen(sandbox.dispose(turn))),
    )
  }
}
