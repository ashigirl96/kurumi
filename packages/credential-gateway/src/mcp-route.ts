import {
  type ToolPage,
  hashTools,
  rpcResponse,
  toolNameRule,
  toolPage,
} from '@kurumi/connections/mcp'
import {
  type Connection,
  type McpProtocol,
  isMcpProtocol,
  mcpProtocols,
} from '@kurumi/connections/model'

import { type makeCall, maxBody } from './connector-call.ts'
import { normalizeTarget } from './normalize.ts'
import type { JudgedRequest, Refusal, Reply } from './request.ts'

const refuse = (kind: Refusal['kind'], message: string): Refusal => ({ kind, message })
const malformed = (message: string) => refuse('malformed', message)

class BadJson extends Error {}

const sticky = (re: RegExp) => new RegExp(re.source, 'y')
const stringRule = sticky(/"(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/)
const numberRule = sticky(/-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/)

/**
 * 重複したキー、大小文字や互換文字だけが違うキー、NUL を含むキー、2^53 を超える整数、孤立したサロゲートがあれば断る。
 * サーバーの実装によって読み方が分かれうるものを、判断の前に取り除く。
 */
export const strictJson = (text: string): unknown => {
  let i = 0
  const space = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i]!)) i += 1
  }
  const string = (): string => {
    stringRule.lastIndex = i
    const m = stringRule.exec(text)
    if (!m) throw new BadJson('文字列が正しくない')
    i += m[0].length
    for (let k = 0; k < m[0].length; k += 1)
      if (m[0].charCodeAt(k) < 0x20) throw new BadJson('文字列に制御文字がある')
    const value: unknown = JSON.parse(m[0])
    if (typeof value !== 'string' || !value.isWellFormed())
      throw new BadJson('孤立したサロゲートがある')
    return value
  }
  const value = (depth: number): unknown => {
    if (depth > 32) throw new BadJson('入れ子が深すぎる')
    space()
    const c = text[i]
    if (c === '{') {
      i += 1
      const out: Record<string, unknown> = Object.create(null)
      const seen = new Set<string>()
      space()
      if (text[i] === '}') return ((i += 1), out)
      for (;;) {
        space()
        const key = string()
        const folded = key.normalize('NFKC').toLowerCase()
        if (key.includes('\0')) throw new BadJson('キーに NUL がある')
        if (seen.has(folded)) throw new BadJson(`キー ${key.slice(0, 40)} が重なっている`)
        seen.add(folded)
        space()
        if (text[i] !== ':') throw new BadJson(': が無い')
        i += 1
        out[key] = value(depth + 1)
        space()
        if (text[i] === ',') i += 1
        else if (text[i] === '}') return ((i += 1), out)
        else throw new BadJson('オブジェクトが正しくない')
      }
    }
    if (c === '[') {
      i += 1
      const out: unknown[] = []
      space()
      if (text[i] === ']') return ((i += 1), out)
      for (;;) {
        out.push(value(depth + 1))
        space()
        if (text[i] === ',') i += 1
        else if (text[i] === ']') return ((i += 1), out)
        else throw new BadJson('配列が正しくない')
      }
    }
    if (c === '"') return string()
    for (const [word, v] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const)
      if (text.startsWith(word, i)) return ((i += word.length), v)
    numberRule.lastIndex = i
    const m = numberRule.exec(text)
    if (!m) throw new BadJson('値が正しくない')
    i += m[0].length
    const n = Number(m[0])
    if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n)))
      throw new BadJson('数が 2^53 を超えるか有限でない')
    return n
  }
  const result = value(0)
  space()
  if (i !== text.length) throw new BadJson('JSON の後ろに続きがある')
  return result
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

const base64Rule = /^[A-Za-z0-9+/]*={0,2}$/

/** 1 回の呼び出し（initialize から道具の呼び出しまで）の間だけ生きる状態。Agent と Connector は書けない */
export type McpSession = {
  sessionId: string | undefined
  initialized: boolean
  /** initialize の応答でサーバーが選んだ版。Kurumi が扱わない版なら undefined のままで、以後の要求は送らない */
  protocol: McpProtocol | undefined
  pages: ToolPage[]
  /** この呼び出しで見えた道具ごとの定義の sha256。undefined の名前は、重なっていて使えない */
  observed: ReadonlyMap<string, string | undefined>
}

export const newSession = (): McpSession => ({
  sessionId: undefined,
  initialized: false,
  protocol: undefined,
  pages: [],
  observed: new Map(),
})

/** 検査を通した要求の JSON-RPC の id（応答を探す）と、tools/list の続きかどうか */
const requestInfo = new WeakMap<JudgedRequest, { id: string | number; cursor: boolean }>()

const envelopeKeys = new Set(['jsonrpc', 'id', 'method', 'params'])

const only = (o: Record<string, unknown>, keys: readonly string[], where: string) => {
  const extra = Object.keys(o).find((k) => !keys.includes(k))
  return extra === undefined
    ? undefined
    : malformed(`${where} に、知らないキー ${extra.slice(0, 40)} がある。`)
}

/**
 * Connector Sandbox の MCP のクライアントが出した要求を、確かめた写し（`routes.mcp`）に照らして 1 つの形にする。
 * 本文は 1 つの JSON-RPC として厳密に読み、知っているキーだけで作り直して送る。ヘッダーは Host が作る。
 */
export const parseMcp =
  (raw: unknown, session: McpSession) =>
  (connection: Connection): JudgedRequest | Refusal => {
    const route = connection.routes.mcp
    if (!route)
      return refuse('destination', `Connection ${connection.name} に MCP の Route が無い。`)
    if (!isObject(raw) || Object.keys(raw).some((k) => k !== 'method' && k !== 'body64'))
      return malformed('MCP の要求に、知らない欄がある。')
    if (raw['method'] !== 'POST')
      return malformed('MCP の要求は POST だけ。サーバーからの流れ（GET）と DELETE は扱わない。')
    const body64 = raw['body64']
    if (typeof body64 !== 'string' || !base64Rule.test(body64) || body64.length % 4 !== 0)
      return malformed('MCP の要求の本文が base64 でない。')
    if ((body64.length / 4) * 3 > maxBody + 3) return malformed('MCP の要求の本文が大きすぎる。')
    let message: unknown
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(body64, 'base64'))
      message = strictJson(text)
    } catch (e) {
      return malformed(
        `MCP の要求の本文を、1 つの JSON-RPC として読めない（${e instanceof BadJson ? e.message : 'UTF-8 か JSON が正しくない'}）。Host とサーバーで読み方が分かれうる本文は送らない。`,
      )
    }
    if (!isObject(message))
      return malformed(
        'MCP の要求の本文は 1 つの JSON-RPC のオブジェクトでなければならない（配列は送らない）。',
      )
    const extra = only(message, [...envelopeKeys], 'JSON-RPC の本文')
    if (extra) return extra
    if (message['jsonrpc'] !== '2.0') return malformed('JSON-RPC の jsonrpc が 2.0 でない。')
    const method = message['method']
    if (typeof method !== 'string')
      return malformed(
        'method の無い本文は送らない。サーバーからの問い合わせへの答えも、サーバーからの問い合わせも受けない。',
      )
    const id = message['id']
    const params = message['params']
    if (params !== undefined && !isObject(params))
      return malformed('JSON-RPC の params がオブジェクトでない。')
    const p = params ?? Object.create(null)
    const idOk =
      id === undefined ||
      (typeof id === 'string' && id.length >= 1 && id.length <= 128) ||
      (typeof id === 'number' && Number.isSafeInteger(id))
    if (!idOk) return malformed('JSON-RPC の id が文字列か整数でない。')

    let built: Record<string, unknown>
    let tool: string | undefined
    let changed: boolean | undefined
    if (method === 'initialize') {
      if (id === undefined) return malformed('initialize に id が無い。')
      if (session.initialized) return malformed('initialize は 1 回の呼び出しで 1 回だけ。')
      const bad = only(p, ['protocolVersion', 'capabilities', 'clientInfo'], 'initialize の params')
      if (bad) return bad
      const version = p['protocolVersion']
      if (!isMcpProtocol(version))
        return malformed(`Kurumi が出す MCP の版は ${mcpProtocols.join('・')} だけ。`)
      if (!isObject(p['capabilities']) || Object.keys(p['capabilities']).length > 0)
        return malformed(
          'capabilities は空でなければならない。入力の要求（elicitation）・sampling・roots を答える側には回らない。',
        )
      built = {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: 'kurumi', version: '1' },
      }
    } else if (session.protocol === undefined)
      return malformed(
        'サーバーと MCP の版が決まっていない。initialize の応答に、Kurumi が扱う版が無かった。',
      )
    else if (method === 'notifications/initialized') {
      if (id !== undefined) return malformed('notifications/initialized に id は付けない。')
      if (Object.keys(p).length > 0)
        return malformed('notifications/initialized に params は付けない。')
      built = {}
    } else if (method === 'tools/list') {
      if (id === undefined) return malformed('tools/list に id が無い。')
      const bad = only(p, ['cursor'], 'tools/list の params')
      if (bad) return bad
      const cursor = p['cursor']
      if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 2048))
        return malformed('tools/list の cursor が文字列でない。')
      built = cursor === undefined ? {} : { cursor }
    } else if (method === 'tools/call') {
      if (id === undefined) return malformed('tools/call に id が無い。')
      const bad = only(p, ['name', 'arguments'], 'tools/call の params')
      if (bad) return bad
      const name = p['name']
      if (typeof name !== 'string' || !toolNameRule.test(name))
        return malformed('道具の名前が、英数字と _ . - の 1〜128 字でない。')
      const args = p['arguments']
      if (args !== undefined && !isObject(args))
        return malformed('tools/call の arguments がオブジェクトでない。')
      if (!session.observed.has(name))
        return malformed(
          `この呼び出しの tools/list に、道具 ${name} が無い。道具の定義を確かめてから呼ぶ。`,
        )
      const seen = session.observed.get(name)
      if (seen === undefined)
        return malformed(`道具 ${name} は、同じ名前の道具が複数あるので呼べない。`)
      tool = name
      const pinned = Object.hasOwn(route.tools, name) ? route.tools[name] : undefined
      changed = pinned !== undefined && pinned !== seen
      built = { name, ...(args !== undefined && { arguments: args }) }
    } else
      return malformed(
        `method ${method.slice(0, 64)} は扱わない。Kurumi が扱うのは initialize・notifications/initialized・tools/list・tools/call だけ。`,
      )

    const body = Buffer.from(
      JSON.stringify({
        jsonrpc: '2.0',
        ...(id !== undefined && { id }),
        method,
        ...(method !== 'notifications/initialized' && { params: built }),
      }),
    )
    if (body.length > maxBody) return malformed('MCP の要求の本文が大きすぎる。')
    const target = normalizeTarget(route.url.path)
    if ('kind' in target) return target
    const headers = new Headers({
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'user-agent': 'kurumi',
    })
    if (session.protocol !== undefined) {
      headers.set('mcp-protocol-version', session.protocol)
      if (session.sessionId !== undefined) headers.set('mcp-session-id', session.sessionId)
    }
    const judged: JudgedRequest = {
      destination: { host: route.url.host, port: route.url.port },
      method: 'POST',
      path: target.path,
      query: target.query,
      headers,
      body,
      mcp: {
        method,
        ...(tool !== undefined && { tool }),
        ...(changed !== undefined && { changed }),
      },
    }
    if (id !== undefined) requestInfo.set(judged, { id, cursor: built['cursor'] !== undefined })
    return judged
  }

const header = (reply: Extract<Reply, { kind: 'response' }>, name: string) =>
  reply.headers.find(([k]) => k.toLowerCase() === name)?.[1] ?? null

/** 呼び出しごとの状態を、応答から更新する。読めない応答は、何も覚えない（道具は呼べないまま） */
export const observeMcp = (session: McpSession, judged: JudgedRequest, reply: Reply) => {
  if (reply.kind !== 'response' || reply.status < 200 || reply.status >= 300) return
  const method = judged.mcp?.method
  if (method === 'initialize') {
    session.initialized = true
    const id = header(reply, 'mcp-session-id')
    if (id !== null && /^[\x21-\x7e]{1,128}$/.test(id)) session.sessionId = id
    const info = requestInfo.get(judged)
    const found =
      info &&
      rpcResponse(
        header(reply, 'content-type'),
        Buffer.from(reply.body64, 'base64').toString('utf8'),
        info.id,
      )
    const version =
      found && 'result' in found && isObject(found.result) && found.result['protocolVersion']
    if (isMcpProtocol(version)) session.protocol = version
  } else if (method === 'tools/list') {
    const info = requestInfo.get(judged)
    if (!info?.cursor) session.pages = []
    const found =
      info &&
      rpcResponse(
        header(reply, 'content-type'),
        Buffer.from(reply.body64, 'base64').toString('utf8'),
        info.id,
      )
    const page = found && 'result' in found ? toolPage(found.result) : undefined
    if (page) session.pages.push(page)
    session.observed = hashTools(session.pages)
  }
}

/** 道具を呼ばずに判断だけを尋ねるときの状態。道具の定義は確かめた写しのままとみなす */
export const askSession = (connection: Connection, tool: string): McpSession => ({
  ...newSession(),
  protocol: mcpProtocols[0],
  observed: new Map([[tool, connection.routes.mcp?.tools[tool] ?? 'unpinned']]),
})

type CallEntry = NonNullable<Parameters<typeof makeCall>[0]['entry']>

/** `makeCall` の MCP の入口。呼び出しごとに新しい状態を持つ */
export const mcpEntry = (): CallEntry => {
  const session = newSession()
  return {
    route: 'mcp',
    parse: (raw) => parseMcp(raw, session),
    observe: (judged, reply) => observeMcp(session, judged, reply),
  }
}
