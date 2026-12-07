import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Schema } from 'effect'

const Step = Schema.Struct({
  wait: Schema.optional(Schema.String),
  crash: Schema.optional(Schema.Number),
  hang: Schema.optional(Schema.Boolean),
  /** Message を読んでも会話記録に user の行を書かない。本物の CLI が列に置いたまま、まだ読み始めていない状態になる */
  unrecorded: Schema.optional(Schema.Boolean),
  /** 会話記録の最後に、書きかけの行を残す。`crash` と組むと、書いている途中で落ちた CLI になる */
  corrupt: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  apiError: Schema.optional(Schema.String),
  reply: Schema.optional(Schema.String),
})

export const Script = Schema.Struct({
  steps: Schema.optional(Schema.Array(Step)),
  runs: Schema.optional(Schema.Array(Schema.Array(Step))),
  lingerMs: Schema.optional(Schema.Number),
  /** `interrupt` の要求に答えない CLI */
  ignoreInterrupt: Schema.optional(Schema.Boolean),
  /**
   * 入力が閉じられると、実行中のターンを切り上げ、列に残った Message を読んで会話記録に書く CLI。
   * `close()` は入力を閉じてから止めるので、本物の CLI は、コンテナが消えるまでの間に列の Message を処理した
   */
  readQueueOnClose: Schema.optional(Schema.Boolean),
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

  // Host が kill -9 で落ちると、本物のコンテナは起動のときに消されるが、偽の CLI は残って CPU を使い続ける
  setInterval(() => {
    if (process.ppid === 1) process.exit(1)
  }, 200)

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
  let interrupted = false

  // 閉じた後の標準出力への書き込みで落ちないようにする
  process.stdout.on('error', () => {})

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

  const interrupt = (request: { cancel_queued?: boolean }, requestId: string) => {
    appendFileSync(join(dir, 'interrupts.jsonl'), `${JSON.stringify(request)}\n`)
    if (readScript().ignoreInterrupt) return
    const cancelled = request.cancel_queued === true ? queue.splice(0).map((m) => m.uuid) : []
    interrupted = true
    respond(requestId, {
      still_queued: queue.map((m) => m.uuid),
      ...(request.cancel_queued === true ? { cancelled } : {}),
    })
  }

  const onLine = (line: string) => {
    const message = JSON.parse(line)
    if (message.type === 'control_request')
      if (message.request.subtype === 'interrupt') interrupt(message.request, message.request_id)
      else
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
      const text =
        typeof content === 'string'
          ? content
          : content.map((b: { text: string }) => b.text).join('')
      // 本物の CLI は、列に置いた Message の uuid を、user の行を書くまで会話記録に残さない
      record({ type: 'queue-operation', operation: 'enqueue', content: text })
      queue.push({ uuid: message.uuid ?? crypto.randomUUID(), text })
      wake?.()
    }
  }

  /** `interrupt` の要求が届くと、待ちをやめる */
  const wasInterrupted = () => interrupted
  const waitUntil = async (done: () => boolean) => {
    while (!done() && !wasInterrupted()) await sleep(10)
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
    if (!step.unrecorded) record({ type: 'user', uuid, message: { role: 'user', content: text } })
    // 本物の CLI は、`interrupt` で止めた後のターンに Reply も会話記録への書き込みも出さず、error_during_execution で終える
    const aborted = () => {
      if (!interrupted) return false
      interrupted = false
      lastFailed = true
      out({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        num_turns: 1,
        duration_ms: 0,
        duration_api_ms: 0,
        total_cost_usd: 0,
        permission_denials: [],
        stop_reason: null,
        errors: ['interrupted'],
        user_message_uuid: uuid,
        user_message_uuids: [uuid],
        uuid: crypto.randomUUID(),
      })
      return true
    }
    if (step.wait !== undefined) {
      writeFileSync(join(dir, `${step.wait}.reached`), '')
      await waitUntil(() => existsSync(join(dir, `${step.wait}.go`)))
      if (aborted()) return
    }
    if (step.corrupt) appendFileSync(transcript, `{"type":"user","uuid":"${uuid.slice(0, 8)}`)
    if (step.crash !== undefined) process.exit(step.crash)
    if (step.hang) {
      await waitUntil(() => false)
      if (aborted()) return
    }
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
    if (readScript().readQueueOnClose) {
      for (const m of queue.splice(0))
        record({ type: 'user', uuid: m.uuid, message: { role: 'user', content: m.text } })
      interrupted = true
    }
    wake?.()
  })()

  for (;;) {
    const next = queue.shift()
    if (next) await handle(next)
    else if (ended) break
    else await new Promise<void>((resolve) => (wake = resolve))
  }
  await reading
  await sleep(readScript().lingerMs ?? 0)
  // 本物の CLI は、最後の result が失敗のまま入力が終わると exit 1 で終わる
  process.exit(lastFailed ? 1 : 0)
}

if (import.meta.main) await main()
