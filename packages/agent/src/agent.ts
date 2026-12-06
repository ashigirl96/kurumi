import { query, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'

import type { Sandbox } from './sandbox.ts'

export const runAgent = async (
  sandbox: Sandbox,
  prompt: string,
  signal?: AbortSignal,
): Promise<SDKResultMessage> => {
  const q = query({
    prompt,
    options: {
      cwd: '/work',
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      // 作業場所と HOME はエージェントが書けるので、そこの設定・hooks・MCP を読ませない
      settingSources: [],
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
    for await (const message of q) if (message.type === 'result') return message
  } finally {
    q.close()
  }
  throw new Error('the agent ended without a result')
}
