import { createHash } from 'node:crypto'

import type { HostPort, McpRoute } from './model.ts'

/** 仕様では SHOULD の道具名の形。外れた名前は、道具として扱わない */
export const toolNameRule = /^[A-Za-z0-9_.-]{1,128}$/

export const mcpMethods = ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : typeof v === 'object' && v !== null
      ? Object.fromEntries(
          Object.entries(v)
            .toSorted(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, x]) => [k, sortKeys(x)]),
        )
      : v

const hashed = ['name', 'title', 'description', 'inputSchema', 'outputSchema', 'annotations']

/** 道具の定義の sha256。名前・説明・入出力の定義・注釈のどれかが変われば変わる */
export const toolHash = (tool: Record<string, unknown>): string =>
  createHash('sha256')
    .update(JSON.stringify(sortKeys(Object.fromEntries(hashed.map((k) => [k, tool[k]])))))
    .digest('hex')

export type ToolPage = {
  readonly tools: readonly Record<string, unknown>[]
  readonly nextCursor: string | undefined
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

/** `tools/list` の result。形が違えば undefined。名前の形に合わない道具は落とす */
export const toolPage = (result: unknown): ToolPage | undefined => {
  if (!isObject(result) || !Array.isArray(result['tools'])) return undefined
  const cursor = result['nextCursor']
  if (cursor !== undefined && typeof cursor !== 'string') return undefined
  return {
    tools: result['tools'].filter(
      (t): t is Record<string, unknown> =>
        isObject(t) && typeof t['name'] === 'string' && toolNameRule.test(t['name']),
    ),
    nextCursor: cursor === '' ? undefined : cursor,
  }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * 応答の本文（JSON か SSE）から、id の合う JSON-RPC の応答を取り出す。
 * サーバーが同じ流れに載せた通知や問い合わせは読み捨てる。
 */
export const rpcResponse = (
  contentType: string | null,
  body: string,
  id: string | number,
): { readonly result: unknown } | { readonly error: unknown } | undefined => {
  const pick = (m: unknown) =>
    isObject(m) && m['id'] === id
      ? Object.hasOwn(m, 'result')
        ? { result: m['result'] }
        : Object.hasOwn(m, 'error')
          ? { error: m['error'] }
          : undefined
      : undefined
  if (!(contentType ?? '').toLowerCase().startsWith('text/event-stream'))
    return pick(parseJson(body))
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n')
    const found = data === '' ? undefined : pick(parseJson(data))
    if (found) return found
  }
  return undefined
}

/** 道具ごとの定義の sha256。同じ名前（大小文字を畳んで同じものを含む）が 2 つあれば、その名前は使えない（undefined） */
export const hashTools = (pages: readonly ToolPage[]): ReadonlyMap<string, string | undefined> => {
  const found = new Map<string, string | undefined>()
  const folded = new Map<string, string>()
  for (const page of pages)
    for (const tool of page.tools) {
      const name = tool['name']
      if (typeof name !== 'string') continue
      const key = name.toLowerCase()
      const clash = folded.get(key)
      if (clash !== undefined) {
        found.set(clash, undefined)
        found.set(name, undefined)
        continue
      }
      folded.set(key, name)
      found.set(name, toolHash(tool))
    }
  return found
}

const hostRule = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
const pathRule = /^\/([A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*\/?)?$/

/** https だけ。userinfo・query・fragment は断る。理由を返すか、宛先を返す */
export const parseMcpUrl = (raw: string): (HostPort & { readonly path: string }) | string => {
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (!url) return `${raw} is not a URL`
  if (url.protocol !== 'https:') return 'give an https URL'
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
    return 'the URL must not have user information, a query or a fragment'
  if (raw.includes('?') || raw.includes('#')) return 'the URL must not have a query or a fragment'
  if (!hostRule.test(url.hostname)) return `host ${url.hostname} is not a plain name`
  if (!pathRule.test(url.pathname)) return `path ${url.pathname} is not allowed`
  return {
    host: url.hostname,
    port: url.port === '' ? 443 : Number(url.port),
    path: url.pathname,
  }
}

export const mcpUrlOf = (u: McpRoute['url']) =>
  `https://${u.host}${u.port === 443 ? '' : `:${u.port}`}${u.path}`
