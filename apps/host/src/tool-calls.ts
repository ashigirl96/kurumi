import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { type ToolCall, toolCallLimits } from '@kurumi/host-api'

const store = (text: string, proxyToken: string) => {
  const concealed = text.replaceAll(proxyToken, '[proxy token]')
  const cut = concealed.length - toolCallLimits.characters
  return cut > 0
    ? `${concealed.slice(0, toolCallLimits.characters)}\n[${cut} characters cut]`
    : concealed
}

const outputOf = (
  content: string | readonly { readonly type: string; readonly text?: string }[] | undefined,
) =>
  typeof content === 'string'
    ? content
    : (content ?? []).map((b) => (b.type === 'text' ? (b.text ?? '') : `[${b.type}]`)).join('\n')

const inputOf = (input: unknown, proxyToken: string) =>
  Object.fromEntries(
    Object.entries(typeof input === 'object' && input !== null ? input : {}).map(([k, v]) => [
      k,
      store(typeof v === 'string' ? v : (JSON.stringify(v) ?? ''), proxyToken),
    ]),
  )

export const recordToolCalls = (
  calls: readonly ToolCall[],
  message: SDKMessage,
  now: number,
  proxyToken: string,
): readonly ToolCall[] => {
  if (message.type === 'assistant') {
    const added = message.message.content.flatMap((b): ToolCall[] =>
      b.type === 'tool_use' && !calls.some((c) => c.id === b.id)
        ? [{ id: b.id, name: b.name, input: inputOf(b.input, proxyToken), startedAt: now }]
        : [],
    )
    return added.length === 0 ? calls : [...calls, ...added].slice(-toolCallLimits.calls)
  }
  if (message.type !== 'user' || typeof message.message.content === 'string') return calls
  const results = message.message.content.flatMap((b) => (b.type === 'tool_result' ? [b] : []))
  if (results.length === 0) return calls
  return calls.map((c) => {
    const block = results.find((b) => b.tool_use_id === c.id)
    return block === undefined
      ? c
      : {
          ...c,
          result: {
            isError: block.is_error === true,
            output: store(outputOf(block.content), proxyToken),
            finishedAt: now,
          },
        }
  })
}
