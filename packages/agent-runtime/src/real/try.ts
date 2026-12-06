// ターミナルを 1 つのチャンネルに見立てて Agent Runtime を手元で試す開発用の script。チャンネルの実装ではない。
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import type { OutboundToDeliver } from '../channel/outbound.ts'
import { Runtime } from '../runtime.ts'
import { agentImageTag, dockerSandbox } from '../sandbox/agent-sandbox.ts'
import { sqliteDbLayer } from '../testing/db.ts'
import { realAgent, realGit, startRealStack } from './stack.ts'

const usage = `usage: CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> [GITHUB_REAL_PAT=<PAT>] bun packages/agent-runtime/src/real/try.ts [--model haiku]`

const args = process.argv.slice(2)
const option = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const model = option('--model') ?? 'haiku'

if (!process.env['CLAUDE_REAL_TOKEN']) {
  console.error(usage)
  process.exit(1)
}
const image = agentImageTag()
if (!execFileSync('docker', ['images', '-q', image]).toString().trim()) {
  console.error(
    `イメージ ${image} がありません。先に作ってください:\n  bun run kurumi image prepare`,
  )
  process.exit(1)
}

const stack = await startRealStack({
  agentLabel: 'kurumi.agent=try',
  relayName: 'kurumi-try-relay',
})

const stateDir = process.env['KURUMI_TRY_DIR'] ?? join(homedir(), '.kurumi', 'try')
mkdirSync(stateDir, { recursive: true })

const channel = 'terminal'
const tty = process.stdout.isTTY
const color = (code: number, text: string) => (tty ? `\x1b[${code}m${text}\x1b[0m` : text)
const kindColor = {
  final: 32,
  progress: 36,
  notice: 33,
  schedule: 35,
  'schedule-refresh': 35,
} as const

const rl = createInterface({ input: process.stdin, prompt: process.stdin.isTTY ? '> ' : '' })
const show = (text: string) => {
  if (tty) process.stdout.write('\r\x1b[2K')
  console.log(text)
  if (!ended) rl.prompt(true)
}

// Runtime の起動より前に届いた行も取りこぼさないよう、すぐ聞き始める。
const lines: string[] = []
let ended = false
let drain = true
let wake: (() => void) | undefined
rl.on('line', (l) => {
  lines.push(l)
  wake?.()
})
rl.on('close', () => {
  ended = true
  wake?.()
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    lines.length = 0
    ended = true
    drain = false
    wake?.()
  })
}

const deliver = (m: OutboundToDeliver) =>
  Effect.sync(() => {
    show(
      color(kindColor[m.kind], `[${m.kind}]`) +
        ` ${m.body}${m.kind === 'final' || m.kind === 'schedule' ? m.cards.map((c) => ` [${c.summary}]`).join('') : ''}`,
    )
    return []
  })

const program = Effect.gen(function* () {
  const runtime = yield* Runtime
  const sql = yield* SqlClient.SqlClient

  const idle = Effect.gen(function* () {
    const [inbound] = yield* sql<{
      n: number
    }>`SELECT count(*) AS n FROM inbound_messages WHERE outcome IS NULL`
    const [outbound] = yield* sql<{
      n: number
    }>`SELECT count(*) AS n FROM outbound_messages WHERE state != 'delivered'`
    return inbound!.n === 0 && outbound!.n === 0
  })

  const handle = (line: string) =>
    Effect.gen(function* () {
      const text = line.trim()
      if (!text) return
      yield* runtime.receive({
        channel,
        room: 'terminal',
        agent: realAgent,
        platformMessageId: crypto.randomUUID(),
        sender: 'terminal-user',
        senderName: 'terminal-user',
        fromUser: true,
        conversationKind: 'dm',
        conversationName: 'terminal',
        mentioned: false,
        body: text,
        receivedAt: new Date(),
      })
    })

  while (true) {
    const line = lines.shift()
    if (line !== undefined) {
      yield* handle(line)
      continue
    }
    if (ended) break
    yield* Effect.promise(() => new Promise<void>((resolve) => (wake = resolve)))
  }

  if (drain) {
    let quiet = 0
    while (quiet < 3) {
      quiet = (yield* idle) ? quiet + 1 : 0
      yield* Effect.sleep('300 millis')
    }
  }
})

const config = {
  agents: {
    [realAgent]: {
      dir: join(stateDir, 'data'),
      model,
      git: realGit,
      channels: { [channel]: { deliver } },
    },
  },
  sandbox: dockerSandbox(stack.dockerConfig),
  credentialGateway: stack.gateway,
}

try {
  await Effect.runPromise(
    program.pipe(
      Effect.provide(
        Runtime.layer(config).pipe(Layer.provideMerge(sqliteDbLayer(join(stateDir, 'try.db')))),
      ),
    ),
  )
} finally {
  rl.close()
  await stack.stop()
}
