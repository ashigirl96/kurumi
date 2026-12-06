// 承認待ちの Bash が、本物の Claude Code の中で切れずに待てるかと、保留の長さを測る開発用の script。
// 利用者への表示（Slack）は無く、答えは `--hold` 秒の後に script が出す。答えを出さなければ時間切れまで待つ。
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Connection, ConnectorRef } from '@kurumi/connections/model'
import { makeApprovals } from '@kurumi/credential-gateway/approvals'
import { fakeUpstream } from '@kurumi/credential-gateway/testing'
import { Effect, Layer } from 'effect'

import type { OutboundToDeliver } from '../channel/outbound.ts'
import { Runtime } from '../runtime.ts'
import { agentImageTag, dockerSandbox } from '../sandbox/agent-sandbox.ts'
import { sqliteDbLayer } from '../testing/db.ts'
import { realAgent, realGit, startRealStack } from './stack.ts'

const usage = `usage: CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> bun packages/agent-runtime/src/real/approval-hold.ts [--hold <秒>] [--timeout <秒>] [--model haiku]
  --hold     表示から答え（許可）までの秒。省くと答えず、時間切れを待つ
  --timeout  承認の時間切れの秒。既定は 900（15 分）
  --heartbeat 待つ間に状態の行を繰り返す秒。既定は 30、0 で繰り返さない`

const args = process.argv.slice(2)
const option = (name: string) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const holdSeconds = option('--hold') === undefined ? undefined : Number(option('--hold'))
const timeoutSeconds = Number(option('--timeout') ?? 900)
// 本番の入口と同じ 30 秒。0 にすると、行を繰り返さない（切られる長さを測るとき）
const heartbeatSeconds = Number(option('--heartbeat') ?? 30)
const model = option('--model') ?? 'haiku'

if (!process.env['CLAUDE_REAL_TOKEN']) {
  console.error(usage)
  process.exit(1)
}
if (!execFileSync('docker', ['images', '-q', agentImageTag()]).toString().trim()) {
  console.error(`イメージ ${agentImageTag()} がありません。先に: bun run kurumi image prepare`)
  process.exit(1)
}

const stamp = () => new Date().toISOString()
const log = (what: string, detail: object = {}) =>
  console.log(JSON.stringify({ at: stamp(), what, ...detail }))
const startedAt = Date.now()
const seconds = () => Math.round((Date.now() - startedAt) / 100) / 10

const ref: ConnectorRef = { name: 'github', origin: 'shipped' }
const host = 'api.example.test'
const connection: Connection = {
  id: 'c-approval-hold',
  name: 'inbox',
  service: host,
  account: null,
  model: false,
  state: 'usable',
  destinations: [
    {
      host,
      port: 443,
      attach: { kind: 'header', header: 'authorization', format: 'Bearer {value}' },
    },
  ],
  routes: {
    connector: {
      connector: ref,
      declaration: 'x',
      targets: {
        api: { host, port: 443, basePath: '/', methods: ['POST'], headers: [] },
      },
    },
  },
  verify: null,
}

const upstream = fakeUpstream(() => Response.json({ ok: true }))
let shownAt: number | undefined
let settled: unknown
const approvals = makeApprovals({
  timeout: `${timeoutSeconds} seconds`,
  view: {
    show: (p) =>
      Effect.sync(() => {
        shownAt = Date.now()
        log('approval shown', { id: p.id, expiresAt: p.expiresAt.toISOString() })
        if (holdSeconds !== undefined)
          setTimeout(
            () => void Effect.runPromise(approvals.answer(p.id, 'approved', 'approval-hold')),
            holdSeconds * 1000,
          )
      }),
    settle: (_p, result) =>
      Effect.sync(() => {
        settled = result
        log('approval settled', { result })
      }),
  },
})

const stack = await startRealStack({
  // 他の本物の確認の後始末（`kurumi.agent=real-checks` の削除）に、長い待ちを巻き込まれないよう、別のラベルにする
  agentLabel: 'kurumi.agent=approval-hold',
  relayName: 'kurumi-real-approval-relay',
  approvals: approvals.port,
  connector: {
    upstreams: { [`${host}:443`]: upstream.origin },
    seed: {
      connections: [connection],
      credentials: { [connection.id]: { value: 'made-up-credential-for-measurement' } },
      assignments: [{ agent: realAgent, connectionId: connection.id, defaultDecision: 'ask' }],
    },
    entrance: async (ctx, req, res) => {
      const text = await new Promise<string>((resolve) => {
        let received = ''
        req.on('data', (chunk) => void (received += chunk))
        req.on('end', () => resolve(received))
      })
      const body: { action: string } = JSON.parse(text)
      log('call received', { action: body.action })
      let beat: ReturnType<typeof setInterval> | undefined
      res.once('close', () => clearInterval(beat))
      const opened = await Effect.runPromise(
        ctx
          .openCall({
            connectionId: connection.id,
            connector: ref,
            action: body.action,
            onWaiting: () => {
              if (beat !== undefined) return
              const waiting = `${JSON.stringify({ state: 'waiting', reason: 'approval-required' })}\n`
              res.writeHead(200, { 'content-type': 'application/x-ndjson' }).write(waiting)
              if (heartbeatSeconds > 0)
                beat = setInterval(() => void res.write(waiting), heartbeatSeconds * 1000)
            },
          })
          .pipe(Effect.result),
      )
      if (opened._tag === 'Failure') {
        res.end(`${JSON.stringify({ ok: false, error: opened.failure })}\n`)
        return
      }
      const reply = await Effect.runPromise(
        opened.success.submit({ target: 'api', method: 'POST', path: 'probe', headers: {} }),
      )
      await Effect.runPromise(opened.success.close)
      log('call answered', { kind: reply.kind })
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.end(
        `${JSON.stringify(
          reply.kind === 'refused'
            ? { ok: false, error: reply.refusal }
            : { ok: reply.kind === 'response', reply: reply.kind },
        )}\n`,
      )
    },
  },
})

const finals: string[] = []
const deliver = (m: OutboundToDeliver) =>
  Effect.sync(() => {
    if (m.kind === 'final') finals.push(m.body)
    log('delivered', { kind: m.kind, body: m.body.slice(0, 300) })
    return []
  })

const stateDir = mkdtempSync(join(tmpdir(), 'kurumi-approval-hold-'))
const prompt = `Use the Bash tool exactly once, with its timeout parameter set to 1200000 (milliseconds), to run this command: kurumi-action call inbox probe '{}'
When it finishes, reply with only the command's output, verbatim. Do not retry.`

const program = Effect.gen(function* () {
  const runtime = yield* Runtime
  yield* runtime.receive({
    channel: 'terminal',
    room: 'terminal',
    agent: realAgent,
    platformMessageId: crypto.randomUUID(),
    sender: 'terminal-user',
    senderName: 'terminal-user',
    fromUser: true,
    conversationKind: 'dm',
    conversationName: 'terminal',
    mentioned: false,
    body: prompt,
    receivedAt: new Date(),
  })
  const deadline = Date.now() + (timeoutSeconds + 300) * 1000
  while (finals.length === 0 && Date.now() < deadline) yield* Effect.sleep('1 second')
})

try {
  await Effect.runPromise(
    program.pipe(
      Effect.provide(
        Runtime.layer({
          agents: {
            [realAgent]: {
              dir: join(stateDir, 'data'),
              model,
              git: realGit,
              channels: { terminal: { deliver } },
            },
          },
          sandbox: dockerSandbox(stack.dockerConfig),
          credentialGateway: stack.gateway,
        }).pipe(Layer.provideMerge(sqliteDbLayer(join(stateDir, 'try.db')))),
      ),
    ),
  )
  log('result', {
    elapsedSeconds: seconds(),
    heldSeconds: shownAt === undefined ? null : Math.round((Date.now() - shownAt) / 100) / 10,
    upstreamRequests: upstream.requests.length,
    approval: settled,
    finalText: finals[0] ?? null,
  })
} finally {
  upstream.stop()
  await stack.stop()
}
