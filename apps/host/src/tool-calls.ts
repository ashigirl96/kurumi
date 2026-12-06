import { type ToolCall, toolCallLimits } from '@kurumi/host-api'
import { Option, Schema } from 'effect'

const ToolUse = Schema.Struct({
  type: Schema.Literal('tool_use'),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Record(Schema.String, Schema.Unknown),
})

const ToolResult = Schema.Struct({
  type: Schema.Literal('tool_result'),
  tool_use_id: Schema.String,
  is_error: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Union([
      Schema.String,
      Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
    ]),
  ),
})

const decodeMessage = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literals(['assistant', 'user']),
    message: Schema.Struct({ content: Schema.Array(Schema.Unknown) }),
  }),
)

const decodeBlock = Schema.decodeUnknownOption(Schema.Union([ToolUse, ToolResult]))

const store = (text: string, proxyToken: string) => {
  const concealed = text.replaceAll(proxyToken, '[proxy token]')
  const limit = toolCallLimits.charactersPerText
  const cut = concealed.length - limit
  return cut > 0 ? `${concealed.slice(0, limit)}\n[${cut} characters cut]` : concealed
}

const outputOf = (content: typeof ToolResult.Type.content) =>
  typeof content === 'string'
    ? content
    : (content ?? []).map((b) => (b.type === 'text' ? (b.text ?? '') : `[${b.type}]`)).join('\n')

export const recordToolCalls = (
  calls: readonly ToolCall[],
  message: unknown,
  now: number,
  proxyToken: string,
): readonly ToolCall[] => {
  const decoded = decodeMessage(message)
  if (Option.isNone(decoded)) return calls
  const blocks = decoded.value.message.content.flatMap((b) => Option.toArray(decodeBlock(b)))
  const added = blocks.flatMap((b): ToolCall[] =>
    b.type === 'tool_use' && !calls.some((c) => c.id === b.id)
      ? [
          {
            id: b.id,
            name: store(b.name, proxyToken),
            input: Object.fromEntries(
              Object.entries(b.input).map(([k, v]) => [
                k,
                store(typeof v === 'string' ? v : (JSON.stringify(v) ?? ''), proxyToken),
              ]),
            ),
            startedAt: now,
          },
        ]
      : [],
  )
  const results = blocks.flatMap((b) => (b.type === 'tool_result' ? [b] : []))
  if (added.length === 0 && results.length === 0) return calls
  return [...calls, ...added].slice(-toolCallLimits.callsPerRun).map((c) => {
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
