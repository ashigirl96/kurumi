import { type Engine, run } from './wire.ts'

// MCP のクライアント。Engine の 1 つで、Codemode に依らない。取り替えるときは、この Engine だけを替える。
// 持つのはネットワークも Credential も無い口だけで、要求は Host が検査して組み直し、Authorization も Host が付ける。
// Host は `initialize`・`notifications/initialized`・`tools/list`・`tools/call` の 4 つだけを通し、POST しか受けない。
// サーバーが応答の流れに載せる問い合わせ（elicitation など）には答えない。答える口が Host に無い。

type Reply = Awaited<ReturnType<Parameters<Engine['invoke']>[2]['request']>>
type Io = Parameters<Engine['invoke']>[2]

const protocolVersions = ['2025-11-25', '2025-06-18']
const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

const post = async (io: Io, message: unknown): Promise<Extract<Reply, { kind: 'response' }>> => {
  const reply = await io.request({
    method: 'POST',
    body64: Buffer.from(JSON.stringify(message)).toString('base64'),
  })
  if (reply.kind === 'refused')
    throw new Error(`refused: ${reply.refusal.kind}: ${reply.refusal.message}`)
  if (reply.kind === 'unknown') throw new Error('the result of the request is unknown')
  if (reply.status < 200 || reply.status >= 300)
    throw new Error(`the server answered with status ${reply.status}`)
  return reply
}

/** JSON か SSE の応答から、自分の id の応答だけを取り出す */
const answerOf = (reply: Extract<Reply, { kind: 'response' }>, id: number): unknown => {
  const type = reply.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? ''
  const text = Buffer.from(reply.body64, 'base64').toString('utf8')
  const messages = type.toLowerCase().startsWith('text/event-stream')
    ? text
        .split(/\r?\n\r?\n/)
        .map((e) =>
          e
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).replace(/^ /, ''))
            .join('\n'),
        )
        .filter((d) => d !== '')
        .map((d) => JSON.parse(d) as unknown)
    : [JSON.parse(text) as unknown]
  const mine = messages.find(
    (m) => isObject(m) && m['id'] === id && ('result' in m || 'error' in m),
  )
  if (!isObject(mine)) throw new Error('the server sent no answer to the request')
  if (isObject(mine['error']))
    throw new Error(
      `the server returned an error: ${String(mine['error']['message']).slice(0, 500)}`,
    )
  return mine['result']
}

const open = async (io: Io) => {
  let id = 0
  const rpc = async (method: string, params?: unknown) => {
    id += 1
    return answerOf(
      await post(io, { jsonrpc: '2.0', id, method, ...(params !== undefined && { params }) }),
      id,
    )
  }
  const init = await rpc('initialize', {
    protocolVersion: protocolVersions[0],
    capabilities: {},
    clientInfo: { name: 'kurumi', version: '1' },
  })
  const chosen = isObject(init) ? init['protocolVersion'] : undefined
  if (typeof chosen !== 'string' || !protocolVersions.includes(chosen))
    throw new Error(
      `the server chose the protocol version ${String(chosen).slice(0, 40)}, which Kurumi does not speak`,
    )
  await post(io, { jsonrpc: '2.0', method: 'notifications/initialized' })
  const tools = async (): Promise<Record<string, unknown>[]> => {
    const all: Record<string, unknown>[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page += 1) {
      const result = await rpc('tools/list', cursor === undefined ? undefined : { cursor })
      if (!isObject(result) || !Array.isArray(result['tools']))
        throw new Error('tools/list returned an unknown shape')
      all.push(...result['tools'].filter(isObject))
      cursor = typeof result['nextCursor'] === 'string' ? result['nextCursor'] : undefined
      if (cursor === undefined) return all
    }
    throw new Error('tools/list has too many pages')
  }
  return { rpc, tools }
}

/** `tools/list` は、Host の入口が道具を発見するための予約名（道具の名前に `/` は使えない） */
const engine: Engine = {
  list: async () => [],
  describe: async () => undefined,
  run: async () => {
    throw new Error('an MCP server runs no script')
  },
  invoke: async (action, input, io) => {
    const { rpc, tools } = await open(io)
    const listed = await tools()
    if (action === 'tools/list')
      return {
        tools: listed.map((t) => ({
          name: t['name'],
          description: t['description'] ?? '',
          inputSchema: t['inputSchema'] ?? {},
          outputSchema: t['outputSchema'] ?? null,
        })),
      }
    if (!listed.some((t) => t['name'] === action)) throw new Error(`unknown tool ${action}`)
    if (input !== null && input !== undefined && !isObject(input))
      throw new Error('the input of a tool must be an object')
    return await rpc('tools/call', { name: action, arguments: input ?? {} })
  },
}

await run(engine)
