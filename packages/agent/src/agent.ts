import type { UUID } from 'node:crypto'

import {
  type Query,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'

import { containerWorkspace, type Sandbox } from './sandbox.ts'

/** Streaming Input の入力。`end` で入力を終えると、CLI は列に残った Message を処理しきってから終わる */
export type Inbox = AsyncIterable<SDKUserMessage> & {
  readonly push: (message: SDKUserMessage) => void
  readonly end: () => void
}

export const makeInbox = (): Inbox => {
  const queue: SDKUserMessage[] = []
  let ended = false
  let wake: (() => void) | undefined
  const notify = () => wake?.()
  return {
    push: (message) => {
      if (ended) return
      queue.push(message)
      notify()
    },
    end: () => {
      ended = true
      notify()
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queue.shift()
        if (next !== undefined) yield next
        else if (ended) return
        else await new Promise<void>((resolve) => (wake = resolve))
      }
    },
  }
}

const isUuid = (id: string): id is UUID =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)

/** `id` は SDK の `uuid` にそのまま使い、result の `user_message_uuids` と会話記録から、どの Message か分かる */
export const userMessage = (
  id: string,
  text: string,
  priority?: SDKUserMessage['priority'],
): SDKUserMessage => {
  if (!isUuid(id)) throw new Error(`a message id must be a UUID: ${id}`)
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    uuid: id,
    session_id: '',
    ...(priority === undefined ? {} : { priority }),
  }
}

const cancelQueuedCapability = 'interrupt_cancel_queued_v1'

/** SDK の型には `interrupt()` の引数が無いが、実装は `cancelQueued` を CLI の `cancel_queued` に写す */
const interruptCancelQueued = (q: Query) =>
  (q.interrupt as (options: { readonly cancelQueued: true }) => Promise<unknown>).call(q, {
    cancelQueued: true,
  })

export type AgentHooks = {
  readonly signal?: AbortSignal
  /** Agent Sandbox の CLI を起こす直前に呼ぶ。呼ばれていなければ、CLI は Message を 1 つも読んでいない */
  readonly onSpawn?: () => void
  /**
   * 実行中のターンを止め、CLI の列の Message を取り消す関数を渡す。CLI が init で `interrupt_cancel_queued_v1` を
   * 知らせていれば要求を送って応答まで待ち true で解ける。知らせていなければ何も送らず false で解ける
   */
  readonly onInterrupt?: (interrupt: () => Promise<boolean>) => void
}

export const runAgent = async (
  sandbox: Sandbox,
  input: AsyncIterable<SDKUserMessage>,
  start: { readonly resume: string } | { readonly sessionId: string },
  onMessage: (message: SDKMessage) => void,
  { signal, onSpawn, onInterrupt }: AgentHooks = {},
): Promise<void> => {
  let cancelQueued = false
  const q = query({
    prompt: input,
    options: {
      ...start,
      cwd: containerWorkspace,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      // 'local' を外すと、settings.local.json に加えて CLAUDE.local.md も読まれない
      settingSources: ['user', 'project'],
      strictMcpConfig: true,
      // 隔離はコンテナと Credential Gateway に任せ、組織の設定で止められうる bypassPermissions の代わりに全部許す
      canUseTool: async (_tool, toolInput) => ({ behavior: 'allow', updatedInput: toolInput }),
      spawnClaudeCodeProcess: (options) => {
        const entrypoint = options.env['CLAUDE_CODE_ENTRYPOINT']
        onSpawn?.()
        return sandbox.spawn(['claude', ...options.args], {
          // SDK はホストの環境を丸ごと渡してくるので、許したものだけを渡す
          ...(entrypoint === undefined ? {} : { env: { CLAUDE_CODE_ENTRYPOINT: entrypoint } }),
          signal: options.signal,
        })
      },
    },
  })
  onInterrupt?.(async () => {
    if (!cancelQueued) return false
    await interruptCancelQueued(q)
    return true
  })
  signal?.addEventListener('abort', () => q.close(), { once: true })
  try {
    for await (const message of q) {
      if (message.type === 'system' && message.subtype === 'init')
        cancelQueued = message.capabilities?.includes(cancelQueuedCapability) ?? false
      onMessage(message)
    }
  } finally {
    q.close()
  }
}
