import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Schema } from 'effect'

/** Message ごとの手順。`wait` の後に、`crash`・`hang`・`error`・`apiError`・`reply` の順で最初に当たるものを行う */
const Step = Schema.Struct({
  /** `<名前>.reached` を書き、`<名前>.go` ができるまで待つ */
  wait: Schema.optional(Schema.String),
  /** result を返さず、この exit code で終わる */
  crash: Schema.optional(Schema.Number),
  /** result を返さず、止められるまで待つ */
  hang: Schema.optional(Schema.Boolean),
  /** 失敗の result の subtype */
  error: Schema.optional(Schema.String),
  /** `is_error` の result の `terminal_reason` */
  apiError: Schema.optional(Schema.String),
  reply: Schema.optional(Schema.String),
})

/**
 * `steps[n]` が、CLI が n 番目に処理する Message の手順で、足りない分は最後の手順を繰り返す。
 * `runs[r]` があれば、r 番目に起こした CLI（Run）だけ `steps` の代わりにそれを使う
 */
export const Script = Schema.Struct({
  steps: Schema.optional(Schema.Array(Step)),
  runs: Schema.optional(Schema.Array(Schema.Array(Step))),
  /** 入力が終わってから exit するまで待つ ms。本物の CLI が締め切りの後に終わるまでの間を作る */
  linger: Schema.optional(Schema.Number),
  /** init の能力の一覧 */
  capabilities: Schema.optional(Schema.Array(Schema.String)),
})
export type Script = typeof Script.Type

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const main = async () => {
  const dir = process.env['FAKE_CLI_DIR']!
  const projects = process.env['FAKE_CLI_PROJECTS']!
  const sessionId =
    /--(?:session-id|resume)=(\S+)/.exec(process.env['FAKE_CLI_ARGS'] ?? '')?.[1] ??
    crypto.randomUUID()
  const transcript = join(projects, '-work', `${sessionId}.jsonl`)
  const run = readFileSync(join(dir, 'claude-args'), 'utf8').trim().split('\n').length - 1
  const scriptPath = join(dir, 'script.json')
  const readScript = () =>
    existsSync(scriptPath)
      ? Schema.decodeUnknownSync(Script)(JSON.parse(readFileSync(scriptPath, 'utf8')))
      : {}

  const out = (message: Record<string, unknown>) =>
    process.stdout.write(`${JSON.stringify({ ...message, session_id: sessionId })}\n`)
  const record = (row: Record<string, unknown>) => {
    mkdirSync(join(projects, '-work'), { recursive: true })
    appendFileSync(transcript, `${JSON.stringify({ ...row, sessionId })}\n`)
  }

  const queue: { uuid: string; text: string }[] = []
  let ended = false
  let wake: (() => void) | undefined
  let started = false
  let lastFailed = false
  let handled = 0

  const respond = (requestId: string, response: Record<string, unknown>) =>
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response,
        pending_permission_requests: [],
        pending_user_dialog_requests: [],
      },
    })

  const onLine = (line: string) => {
    const message = JSON.parse(line)
    if (message.type === 'control_request')
      respond(
        message.request_id,
        message.request.subtype === 'initialize'
          ? {
              commands: [],
              agents: [],
              output_style: 'default',
              available_output_styles: ['default'],
              models: [],
              account: {},
              pid: process.pid,
              claude_code_version: '2.1.332',
              capabilities: [],
            }
          : {},
      )
    else if (message.type === 'user') {
      appendFileSync(join(dir, 'received.jsonl'), `${line}\n`)
      const { content } = message.message
      queue.push({
        uuid: message.uuid ?? crypto.randomUUID(),
        text:
          typeof content === 'string'
            ? content
            : content.map((b: { text: string }) => b.text).join(''),
      })
      wake?.()
    }
  }

  const handle = async ({ uuid, text }: { uuid: string; text: string }) => {
    const script = readScript()
    if (!started) {
      started = true
      out({
        type: 'system',
        subtype: 'init',
        cwd: '/work',
        uuid: crypto.randomUUID(),
        tools: [],
        mcp_servers: [],
        model: 'fake-cli',
        permissionMode: 'bypassPermissions',
        capabilities: script.capabilities ?? ['interrupt_cancel_queued_v1'],
      })
    }
    const steps = script.runs?.[run] ?? script.steps ?? []
    const step: typeof Step.Type = steps[Math.min(handled++, steps.length - 1)] ?? {}
    record({ type: 'user', uuid, message: { role: 'user', content: text } })
    if (step.wait !== undefined) {
      writeFileSync(join(dir, `${step.wait}.reached`), '')
      while (!existsSync(join(dir, `${step.wait}.go`))) await sleep(10)
    }
    if (step.crash !== undefined) process.exit(step.crash)
    if (step.hang) await new Promise<never>(() => {})
    const failed = step.error !== undefined || step.apiError !== undefined
    const reply = step.reply ?? `reply to: ${text}`
    const assistantUuid = crypto.randomUUID()
    const content = [{ type: 'text', text: reply }]
    record({ type: 'assistant', uuid: assistantUuid, message: { role: 'assistant', content } })
    out({
      type: 'assistant',
      message: { role: 'assistant', content },
      parent_tool_use_id: null,
      uuid: assistantUuid,
    })
    lastFailed = failed
    out({
      type: 'result',
      subtype: step.error ?? 'success',
      is_error: failed,
      num_turns: 1,
      duration_ms: 0,
      duration_api_ms: 0,
      total_cost_usd: 0,
      permission_denials: [],
      stop_reason: 'end_turn',
      ...(step.error === undefined ? { result: reply } : { errors: [reply] }),
      ...(step.apiError === undefined ? {} : { terminal_reason: step.apiError }),
      user_message_uuid: uuid,
      user_message_uuids: [uuid],
      uuid: crypto.randomUUID(),
    })
  }

  const decoder = new TextDecoder()
  const reading = (async () => {
    let buffer = ''
    for await (const chunk of Bun.stdin.stream()) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) if (line.trim() !== '') onLine(line)
    }
    ended = true
    wake?.()
  })()

  for (;;) {
    const next = queue.shift()
    if (next) await handle(next)
    else if (ended) break
    else await new Promise<void>((resolve) => (wake = resolve))
  }
  await reading
  await sleep(readScript().linger ?? 0)
  // 本物の CLI は、最後の result が失敗のまま入力が終わると exit 1 で終わる
  process.exit(lastFailed ? 1 : 0)
}

if (import.meta.main) await main()
