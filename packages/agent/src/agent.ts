import { query, type SDKMessage, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'

import type { Sandbox } from './sandbox.ts'

export const runAgent = async (
  sandbox: Sandbox,
  prompt: string,
  start: { readonly resume: string } | { readonly sessionId: string },
  onMessage: (message: SDKMessage) => void,
  signal?: AbortSignal,
): Promise<SDKResultMessage> => {
  const q = query({
    prompt,
    options: {
      ...start,
      cwd: '/work',
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      // 'local' を外すと、settings.local.json に加えて CLAUDE.local.md も読まれない
      settingSources: ['user', 'project'],
      strictMcpConfig: true,
      // 隔離はコンテナと Credential Gateway に任せ、組織の設定で止められうる bypassPermissions の代わりに全部許す
      canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input }),
      spawnClaudeCodeProcess: (options) => {
        const entrypoint = options.env['CLAUDE_CODE_ENTRYPOINT']
        return sandbox.spawn(['claude', ...options.args], {
          // SDK はホストの環境を丸ごと渡してくるので、許したものだけを渡す
          ...(entrypoint === undefined ? {} : { env: { CLAUDE_CODE_ENTRYPOINT: entrypoint } }),
          signal: options.signal,
        })
      },
    },
  })
  signal?.addEventListener('abort', () => q.close(), { once: true })
  try {
    for await (const message of q) {
      onMessage(message)
      if (message.type === 'result') return message
    }
  } finally {
    q.close()
  }
  throw new Error('the agent ended without a result')
}
