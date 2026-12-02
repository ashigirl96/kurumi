import { lookup } from 'node:dns/promises'
import {
  request as httpRequest,
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { BlockList, connect, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { pipeline, Readable } from 'node:stream'

import { Data, Effect, Exit, Scope } from 'effect'

import { type Ca, mitmHosts } from './ca.ts'
import { makeCall } from './connector-route.ts'
import { methodOverride, normalizeTarget } from './normalize.ts'
import { handle, queryNames } from './pipeline.ts'
import type {
  Call,
  EntranceContext,
  EntranceHandler,
  GatewayPorts,
  JudgedRequest,
  Outcome,
  Refusal,
  RefusalKind,
  RequestEntry,
  RequestResult,
  Route,
  TurnRef,
} from './request.ts'
import { type HostPort, makeSend, type UpstreamOverrides } from './send.ts'
import { makeTerminators } from './terminators.ts'

export type { UpstreamOverrides }

export type MitmHost = (typeof mitmHosts)[number]

/** Turn に結び付かない出来事だけ。判断した要求は `ports.records` へ行く */
export type GatewayLog =
  | { kind: 'deny'; status: 407 | 502 | 400; host?: string; port?: number }
  | { kind: 'revoke'; turnId: number; sockets: number }

export class GatewayError extends Data.TaggedError('GatewayError')<{ readonly cause: unknown }> {}

export type AgentCredentials = { readonly model?: string; readonly github?: string }

export type CredentialGateway = {
  readonly port: number
  register(grant: { token: string; turnId: number; agent: string }): Effect.Effect<void>
  revoke(token: string): Effect.Effect<void>
}

export type GatewayOptions = UpstreamOverrides & {
  /** 0 なら空いている port。 */
  port: number
  ca: Ca
  credentials: ReadonlyMap<string, AgentCredentials>
  ports: GatewayPorts
  /** 予約名 `kurumi.invalid` への平文の要求を、外へ出さずに受ける。無ければ受けない */
  entrance?: EntranceHandler
  /** Connector の 1 つの要求の、送信から応答を読み切るまでの上限。既定は 60 秒 */
  callTimeoutMs?: number
  log: (entry: GatewayLog) => void
}

export const entranceHost = 'kurumi.invalid'

type Turn = {
  readonly id: number
  readonly token: string
  readonly agent: string
  readonly credentials: AgentCredentials
  readonly sockets: Set<Socket>
  readonly aborts: Set<AbortController>
  readonly calls: Set<Call>
  /** `revoke` がトークンを消した後で閉じる。Connector Sandbox はこれに結ぶ */
  readonly scope: Scope.Closeable
  revoked: boolean
}

const dropped = [
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'upgrade',
  'accept-encoding',
  'authorization',
  'x-api-key',
]

const cliDropped = [
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'upgrade',
  'accept-encoding',
]

type Leg = { readonly turn: Turn } & (
  | { readonly kind: 'legacy'; readonly host: MitmHost }
  | { readonly kind: 'cli'; readonly to: HostPort }
)

const authorizationFor = (host: MitmHost, c: AgentCredentials) =>
  host === 'api.anthropic.com'
    ? c.model && `Bearer ${c.model}`
    : host === 'github.com'
      ? c.github && `Basic ${Buffer.from(`x-access-token:${c.github}`).toString('base64')}`
      : c.github && `Bearer ${c.github}`

// IPv4 の番地は、同じ BlockList の `::ffff:0:0/96` に IPv4 写しとして当たってしまうので、版ごとに分ける。
const internal4 = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  internal4.addSubnet(net, prefix, 'ipv4')

const internal6 = new BlockList()
internal6.addAddress('::', 'ipv6')
internal6.addAddress('::1', 'ipv6')
internal6.addSubnet('fc00::', 7, 'ipv6')
internal6.addSubnet('fe80::', 10, 'ipv6')
internal6.addSubnet('::ffff:0:0', 96, 'ipv6')
internal6.addSubnet('::', 96, 'ipv6')
internal6.addSubnet('64:ff9b::', 96, 'ipv6')
internal6.addSubnet('2002::', 16, 'ipv6')
internal6.addSubnet('ff00::', 8, 'ipv6')

// ホストが居る網の全体を拒む（同じ網の別の機器に届かせない）。インターフェースは増減するので、繋ぐたびに読む。
const isOnHostNetwork = (address: string, type: 'ipv4' | 'ipv6') => {
  const own = new BlockList()
  for (const addrs of Object.values(networkInterfaces()))
    for (const a of addrs ?? []) {
      const [net, prefix] = a.cidr?.split('/') ?? [a.address, undefined]
      const family = a.address.includes(':') ? 'ipv6' : 'ipv4'
      if (prefix === undefined) own.addAddress(a.address, family)
      else own.addSubnet(net!, Number(prefix), family)
    }
  return own.check(address, type)
}

const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535

// 自分の公開の番地は知らないので、ルーターが折り返す環境では、公開 IP を経て port 転送した LAN の機器に届きうる。
export const isDeniedAddress = (address: string, family: number) => {
  const type = family === 6 ? 'ipv6' : 'ipv4'
  return (
    address.includes('%') ||
    address === '255.255.255.255' ||
    (type === 'ipv6' ? internal6 : internal4).check(address, type) ||
    isOnHostNetwork(address, type)
  )
}

/** 検査した IP をそのまま返す。名前を引き直すと、検査のあとに宛先を変えられるため。 */
const resolveDest = async (o: UpstreamOverrides, to: HostPort): Promise<HostPort | undefined> => {
  if (o.connectTo) return o.connectTo(to.host, to.port)
  try {
    const addrs = await lookup(to.host.replace(/^\[(.*)\]$/, '$1'), { all: true })
    const first = addrs[0]
    if (!first || addrs.some((a) => isDeniedAddress(a.address, a.family))) return undefined
    return { host: first.address, port: to.port }
  } catch {
    return undefined
  }
}

const refusalBody = (r: Refusal) =>
  JSON.stringify({ kurumi: { refused: r.kind, message: r.message } })

const parseCli = (to: HostPort, req: IncomingMessage) => (): JudgedRequest | Refusal => {
  const target = normalizeTarget(req.url ?? '')
  if ('kind' in target) return target
  const override = methodOverride(req.headers)
  if (override) return override
  const headers = new Headers()
  for (let i = 0; i < req.rawHeaders.length; i += 2)
    headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!)
  for (const h of cliDropped) headers.delete(h)
  return {
    destination: to,
    method: req.method ?? 'GET',
    path: target.path,
    query: target.query,
    headers,
    body: req,
  }
}

const refuseConnect = (client: Socket, r: Refusal) => {
  const body = refusalBody(r)
  client.end(
    `HTTP/1.1 403 Forbidden\r\nx-kurumi-refusal: ${r.kind}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  )
}

const isMitmHost = (host: string): host is MitmHost =>
  (mitmHosts as readonly string[]).includes(host)

const deny407 =
  'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="kurumi"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'

const closeWith = (status: string) =>
  `HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`

const splitTarget = (target: string, defaultPort: number) => {
  const i = target.lastIndexOf(':')
  const port = i < 0 ? defaultPort : Number(target.slice(i + 1))
  return { host: i < 0 ? target : target.slice(0, i), port }
}

const listen = (server: ReturnType<typeof createServer>, port: number) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const a = server.address()
      if (a !== null && typeof a === 'object') resolve(a.port)
      else reject(new Error('no address'))
    })
  })

const open = async (o: GatewayOptions) => {
  const tokens = new Map<string, Turn>()

  const revokeTurn = (token: string): Effect.Effect<void> => {
    const turn = tokens.get(token)
    if (!turn) return Effect.void
    tokens.delete(token)
    turn.revoked = true
    const sockets = turn.sockets.size
    for (const a of turn.aborts) a.abort()
    for (const s of turn.sockets) s.destroy()
    o.log({ kind: 'revoke', turnId: turn.id, sockets })
    return Effect.forEach([...turn.calls], (c) => c.close, { discard: true }).pipe(
      Effect.andThen(Scope.close(turn.scope, Exit.void)),
    )
  }

  const track = (turn: Turn, s: Socket) => {
    if (turn.revoked) {
      s.destroy()
      return
    }
    if (turn.sockets.has(s)) return
    turn.sockets.add(s)
    s.once('close', () => turn.sockets.delete(s))
  }

  const turnOf = (proxyAuthorization: string | undefined) => {
    const auth = proxyAuthorization ?? ''
    if (!/^basic /i.test(auth)) return undefined
    const token = Buffer.from(auth.slice(6), 'base64')
      .toString()
      .replace(/^[^:]*:/, '')
    return tokens.get(token)
  }

  const send = makeSend({ ...o, resolve: (to) => resolveDest(o, to) })
  const { ports } = o

  const runEntrance = async (turn: Turn, req: IncomingMessage, res: ServerResponse) => {
    const abort = new AbortController()
    turn.aborts.add(abort)
    const ref: TurnRef = { token: turn.token, turnId: turn.id, agent: turn.agent }
    const context: EntranceContext = {
      turn: ref,
      scope: turn.scope,
      signal: abort.signal,
      openCall: (spec) =>
        ports.connections.get(spec.connectionId).pipe(
          Effect.catch(() => Effect.succeed('failed' as const)),
          Effect.flatMap((connection) => {
            if (turn.revoked || connection === 'failed')
              return Effect.fail<Refusal>({
                kind: 'internal',
                message: 'Kurumi の内部の失敗で、呼び出しを始められなかった。',
              })
            if (connection === undefined)
              return Effect.fail<Refusal>({
                kind: 'connection-missing',
                message: 'この Connection は無い。',
              })
            const call = makeCall({
              handle: handle({ ports, send }),
              turn: ref,
              spec,
              timeoutMs: o.callTimeoutMs,
            })
            turn.calls.add(call)
            return Effect.succeed<Call>({
              ...call,
              close: call.close.pipe(Effect.ensuring(Effect.sync(() => turn.calls.delete(call)))),
            })
          }),
        ),
    }
    try {
      await o.entrance!(context, req, res)
    } catch {
      if (res.headersSent) res.destroy()
      else res.writeHead(500, { connection: 'close' }).end()
    } finally {
      turn.aborts.delete(abort)
    }
  }

  const entryFor = (
    turn: Turn,
    route: RequestEntry['route'],
    to: HostPort,
    extra: Partial<RequestEntry> = {},
  ): RequestEntry => ({
    turnId: turn.id,
    agent: turn.agent,
    route,
    connectionId: null,
    connectionName: null,
    host: to.host,
    port: to.port,
    method: null,
    path: null,
    queryNames: null,
    decision: null,
    rule: null,
    ...extra,
  })

  // 記録を書けなければ、送らない。
  const openRecord = (entry: RequestEntry) =>
    Effect.runPromise(ports.records.open(entry)).catch(() => undefined)
  const closeRecord = (id: number, result: RequestResult) =>
    Effect.runPromise(ports.records.close(id, result)).catch(() => {})
  const refuseRecord = async (entry: RequestEntry, kind: RefusalKind) => {
    const id = await openRecord(entry)
    if (id !== undefined) await closeRecord(id, { outcome: 'refused', refusal: kind })
  }

  const respondTo = (res: ServerResponse, turn: Turn, abort: AbortController, outcome: Outcome) => {
    const done = () => turn.aborts.delete(abort)
    if (outcome.kind === 'refused') {
      done()
      res
        .writeHead(403, {
          'content-type': 'application/json',
          'x-kurumi-refusal': outcome.refusal.kind,
        })
        .end(refusalBody(outcome.refusal))
    } else if (outcome.kind === 'unknown') {
      done()
      res
        .writeHead(502, { 'content-type': 'application/json' })
        .end(JSON.stringify({ kurumi: { outcome: 'unknown' } }))
    } else {
      const { response } = outcome
      const cookies = response.headers.getSetCookie()
      res.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        ...(cookies.length > 0 ? { 'set-cookie': cookies } : {}),
      })
      if (response.body) pipeline(Readable.fromWeb(response.body), res, done)
      else {
        res.end()
        done()
      }
    }
  }

  // 繋いだ後に Assignment が変わりうるので、復号した要求ごとに引き直す。
  const cliRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    turn: Turn,
    to: HostPort,
  ) => {
    const abort = new AbortController()
    turn.aborts.add(abort)
    const route: Route = 'cli'
    try {
      const connectionId = await Effect.runPromise(
        ports.assignments.cliRoute(turn.agent, to),
      ).catch(() => 'failed' as const)
      if (connectionId === 'failed') {
        turn.aborts.delete(abort)
        res.writeHead(502, { connection: 'close' }).end()
        return
      }
      if (connectionId === undefined) {
        turn.aborts.delete(abort)
        const refusal: Refusal = {
          kind: 'unassigned',
          message: `この Agent に ${to.host}:${to.port} の Connection は割り当てられていない。`,
        }
        await refuseRecord(entryFor(turn, route, to), 'unassigned')
        res
          .writeHead(403, {
            connection: 'close',
            'content-type': 'application/json',
            'x-kurumi-refusal': 'unassigned',
          })
          .end(refusalBody(refusal))
        return
      }
      const outcome = await Effect.runPromise(
        handle({ ports, send })({
          turn: { token: turn.token, turnId: turn.id, agent: turn.agent },
          route,
          connectionId,
          at: to,
          parse: parseCli(to, req),
        }),
        { signal: abort.signal },
      )
      if (turn.revoked) {
        res.destroy()
        return
      }
      respondTo(res, turn, abort, outcome)
    } catch {
      turn.aborts.delete(abort)
      if (res.headersSent) res.destroy()
      else res.writeHead(502, { connection: 'close' }).end()
    }
  }

  const legacyRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    turn: Turn,
    host: MitmHost,
  ) => {
    const to = { host, port: 443 }
    const target = req.url ?? '/'
    if (!target.startsWith('/')) {
      await refuseRecord(entryFor(turn, 'cli', to, { method: req.method ?? 'GET' }), 'malformed')
      res.writeHead(400, { connection: 'close' }).end()
      return
    }
    const headers = new Headers()
    for (let i = 0; i < req.rawHeaders.length; i += 2)
      headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!)
    for (const h of dropped) headers.delete(h)
    const authorization = authorizationFor(host, turn.credentials)
    if (authorization) headers.set('authorization', authorization)
    const q = target.indexOf('?')
    const path = q < 0 ? target : target.slice(0, q)
    const query = q < 0 ? '' : target.slice(q)
    const recordId = await openRecord(
      entryFor(turn, 'cli', to, {
        method: req.method ?? 'GET',
        path,
        queryNames: queryNames(query),
      }),
    )
    if (recordId === undefined || turn.revoked) {
      res.writeHead(502, { connection: 'close' }).end()
      return
    }
    const abort = new AbortController()
    turn.aborts.add(abort)
    try {
      const upstream = await send(
        { destination: to, method: req.method ?? 'GET', path, query, headers, body: req },
        abort.signal,
      )
      void closeRecord(recordId, { outcome: 'sent', status: upstream.status })
      respondTo(res, turn, abort, { kind: 'sent', response: upstream })
    } catch {
      turn.aborts.delete(abort)
      void closeRecord(recordId, { outcome: 'unknown' })
      if (res.headersSent) res.destroy()
      else res.writeHead(502).end('upstream error')
    }
  }

  const terminators = makeTerminators<Leg>(o.ca, async (req, res, leg) => {
    if (!leg || leg.turn.revoked) {
      res.writeHead(403).end('turn revoked')
      return
    }
    if (leg.kind === 'legacy') await legacyRequest(req, res, leg.turn, leg.host)
    else await cliRequest(req, res, leg.turn, leg.to)
  })

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const turn = turnOf(req.headers['proxy-authorization'])
    if (!turn) {
      o.log({ kind: 'deny', status: 407 })
      req.socket.end(deny407)
      return
    }
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      o.log({ kind: 'deny', status: 400 })
      req.socket.end(closeWith('400 Bad Request'))
      return
    }
    const port = Number(url.port || 80)
    if (!validPort(port)) {
      o.log({ kind: 'deny', status: 400 })
      req.socket.end(closeWith('400 Bad Request'))
      return
    }
    track(turn, req.socket)
    const to = { host: url.hostname, port }
    if (o.entrance && to.host === entranceHost && to.port === 80) {
      await runEntrance(turn, req, res)
      return
    }
    const decision = await Effect.runPromise(ports.assignments.egress(turn.agent, to)).catch(
      () => undefined,
    )
    if (turn.revoked || req.socket.destroyed) return
    if (decision === undefined) {
      o.log({ kind: 'deny', status: 502, ...to })
      req.socket.end(closeWith('502 Bad Gateway'))
      return
    }
    const request = entryFor(turn, 'egress', to, {
      method: req.method ?? 'GET',
      path: url.pathname,
    })
    if (decision === 'deny') {
      await refuseRecord(request, 'egress')
      refuseConnect(req.socket, {
        kind: 'egress',
        message: `${to.host} への通信は許可されていない。`,
      })
      return
    }
    const dest = await resolveDest(o, to)
    if (turn.revoked || req.socket.destroyed) return
    if (!dest) {
      await refuseRecord(request, 'address')
      refuseConnect(req.socket, { kind: 'address', message: `${to.host} の宛先は断った。` })
      return
    }
    const recordId = await openRecord(request)
    if (recordId === undefined) {
      req.socket.end(closeWith('502 Bad Gateway'))
      return
    }
    const headers = { ...req.headers }
    for (const h of ['proxy-authorization', 'proxy-connection']) delete headers[h]
    let upstream: ReturnType<typeof httpRequest>
    try {
      upstream = httpRequest({
        ...dest,
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
        agent: false,
      })
    } catch {
      void closeRecord(recordId, { outcome: 'refused', refusal: 'internal' })
      req.socket.end(closeWith('502 Bad Gateway'))
      return
    }
    upstream.on('socket', (s) => track(turn, s))
    upstream.on('response', (r) => {
      void closeRecord(recordId, { outcome: 'sent', status: r.statusCode })
      res.writeHead(r.statusCode ?? 502, r.headers)
      r.pipe(res)
    })
    upstream.on('error', () => {
      void closeRecord(recordId, { outcome: 'unknown' })
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    })
    req.pipe(upstream)
  })

  type Plan = {
    readonly dest: HostPort
    readonly terminator?: { readonly port: number; readonly legs: Map<number, Leg> }
    readonly leg?: Leg
    readonly recordId?: number
  }

  const planConnect = async (
    turn: Turn,
    client: Socket,
    target: HostPort,
  ): Promise<Plan | undefined> => {
    const mitm = isMitmHost(target.host) && target.port === 443 ? target.host : undefined
    // この枝は #112 で消える。3 つの宛先に手入力の Connection を載せても、それまでは効かない。
    if (mitm) {
      const terminator = await terminators.open(mitm)
      return {
        dest: { host: '127.0.0.1', port: terminator.port },
        terminator,
        leg: { kind: 'legacy', turn, host: mitm },
      }
    }
    const connectionId = await Effect.runPromise(
      ports.assignments.cliRoute(turn.agent, target),
    ).catch(() => 'failed' as const)
    if (turn.revoked || client.destroyed) return undefined
    if (connectionId === 'failed') {
      o.log({ kind: 'deny', status: 502, ...target })
      client.end(closeWith('502 Bad Gateway'))
      return undefined
    }
    if (connectionId !== undefined) {
      // 差し替えた上流は名前を引かないので、内部の番地の検査は本物の宛先だけにかかる。
      const replaced = o.upstreams?.[`${target.host}:${target.port}`] !== undefined
      if (!replaced && !(await resolveDest(o, target))) {
        await refuseRecord(entryFor(turn, 'cli', target, { connectionId }), 'address')
        refuseConnect(client, { kind: 'address', message: `${target.host} の宛先は断った。` })
        return undefined
      }
      const terminator = await terminators.open(target.host)
      return {
        dest: { host: '127.0.0.1', port: terminator.port },
        terminator,
        leg: { kind: 'cli', turn, to: target },
      }
    }
    const entry = entryFor(turn, 'egress', target)
    const decision = await Effect.runPromise(ports.assignments.egress(turn.agent, target)).catch(
      () => undefined,
    )
    if (turn.revoked || client.destroyed) return undefined
    if (decision === undefined) {
      o.log({ kind: 'deny', status: 502, ...target })
      client.end(closeWith('502 Bad Gateway'))
      return undefined
    }
    if (decision === 'deny') {
      await refuseRecord(entry, 'egress')
      refuseConnect(client, {
        kind: 'egress',
        message: `${target.host} への通信は許可されていない。`,
      })
      return undefined
    }
    const dest = await resolveDest(o, target)
    if (turn.revoked || client.destroyed) return undefined
    if (!dest) {
      await refuseRecord(entry, 'address')
      refuseConnect(client, { kind: 'address', message: `${target.host} の宛先は断った。` })
      return undefined
    }
    const recordId = await openRecord(entry)
    if (recordId === undefined) {
      client.end(closeWith('502 Bad Gateway'))
      return undefined
    }
    return { dest, recordId }
  }

  server.on('connect', async (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on('error', () => {})
    const requested = splitTarget(req.url ?? '', 443)
    const turn = turnOf(req.headers['proxy-authorization'])
    if (!turn) {
      o.log({ kind: 'deny', status: 407, ...requested })
      client.end(deny407)
      return
    }
    if (!requested.host || !validPort(requested.port)) {
      o.log({ kind: 'deny', status: 400 })
      client.end(closeWith('400 Bad Request'))
      return
    }
    const target = { host: requested.host.toLowerCase(), port: requested.port }
    track(turn, client)
    const chosen = await planConnect(turn, client, target)
    if (!chosen || turn.revoked || client.destroyed) return
    const { dest, terminator, leg, recordId } = chosen
    let upstream: Socket
    try {
      upstream = connect(dest.port, dest.host)
    } catch {
      if (recordId !== undefined)
        void closeRecord(recordId, { outcome: 'refused', refusal: 'internal' })
      client.end(closeWith('502 Bad Gateway'))
      return
    }
    track(turn, upstream)
    let established = false
    upstream.on('connect', () => {
      established = true
      if (terminator && leg) {
        const p = upstream.localPort!
        terminator.legs.set(p, leg)
        upstream.once('close', () => terminator.legs.delete(p))
      }
      if (recordId !== undefined) void closeRecord(recordId, { outcome: 'sent' })
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    upstream.on('error', () => {
      if (established) return
      if (recordId !== undefined)
        void closeRecord(recordId, { outcome: 'refused', refusal: 'internal' })
      client.end(closeWith('502 Bad Gateway'))
    })
    const closeBoth = () => (client.destroy(), upstream.destroy())
    client.on('close', closeBoth)
    upstream.on('close', closeBoth)
  })

  const port = await listen(server, o.port)

  const stop = () => {
    for (const token of tokens.keys()) Effect.runFork(revokeTurn(token))
    server.close()
    server.closeAllConnections()
    terminators.stop()
  }

  const gateway: CredentialGateway = {
    port,
    register: ({ token, turnId, agent }) =>
      Effect.suspend(() => {
        const closing = revokeTurn(token)
        tokens.set(token, {
          id: turnId,
          token,
          agent,
          credentials: o.credentials.get(agent) ?? {},
          sockets: new Set(),
          aborts: new Set(),
          calls: new Set(),
          scope: Scope.makeUnsafe(),
          revoked: false,
        })
        return closing
      }),
    revoke: (token) => Effect.suspend(() => revokeTurn(token)),
  }
  return { gateway, stop }
}

export const startCredentialGateway = (
  o: GatewayOptions,
): Effect.Effect<CredentialGateway, GatewayError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({ try: () => open(o), catch: (cause) => new GatewayError({ cause }) }),
    ({ stop }) => Effect.sync(stop),
  ).pipe(Effect.map(({ gateway }) => gateway))
