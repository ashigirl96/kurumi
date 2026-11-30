import { lookup } from 'node:dns/promises'
import {
  request as httpRequest,
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { BlockList, connect, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'

import { Data, Effect, type Scope } from 'effect'

import { type Ca, issueLeaf, mitmHosts } from './ca.ts'

export type MitmHost = (typeof mitmHosts)[number]

export type GatewayLog =
  | {
      kind: 'mitm' | 'tunnel' | 'http'
      turnId: number
      host: string
      port: number
      method?: string
      path?: string
      status?: number
    }
  | { kind: 'deny'; status: 407 | 403 | 400; host?: string; port?: number }
  | { kind: 'revoke'; turnId: number; sockets: number }

export class GatewayError extends Data.TaggedError('GatewayError')<{ readonly cause: unknown }> {}

/** Agent に割り当てた用途ごとの資格情報。割り当ての無い用途の宛先には何も差し込まない。 */
export type AgentCredentials = { readonly model?: string; readonly github?: string }

export type CredentialGateway = {
  readonly port: number
  register(grant: { token: string; turnId: number; agent: string }): Effect.Effect<void>
  revoke(token: string): Effect.Effect<void>
}

export type GatewayOptions = {
  /** 0 なら空いている port。 */
  port: number
  ca: Ca
  /** Agent の名前ごと。載っていない Agent のターンには何も差し込まない。 */
  credentials: ReadonlyMap<string, AgentCredentials>
  upstreams?: Partial<Record<MitmHost, string>>
  connectTo?: (
    host: string,
    port: number,
  ) => { host: string; port: number } | Promise<{ host: string; port: number }>
  log: (entry: GatewayLog) => void
}

type Turn = {
  readonly id: number
  readonly credentials: AgentCredentials
  readonly sockets: Set<Socket>
  readonly aborts: Set<AbortController>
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
const resolveDest = async (
  o: GatewayOptions,
  host: string,
  port: number,
): Promise<{ host: string; port: number } | undefined> => {
  if (o.connectTo) return o.connectTo(host, port)
  try {
    const addrs = await lookup(host.replace(/^\[(.*)\]$/, '$1'), { all: true })
    const first = addrs[0]
    if (!first || addrs.some((a) => isDeniedAddress(a.address, a.family))) return undefined
    return { host: first.address, port }
  } catch {
    return undefined
  }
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
  const leaf = await issueLeaf(o.ca)
  const tokens = new Map<string, Turn>()
  const legs = new Map<number, { turn: Turn; host: MitmHost }>()

  const revokeTurn = (token: string) => {
    const turn = tokens.get(token)
    if (!turn) return
    tokens.delete(token)
    turn.revoked = true
    const sockets = turn.sockets.size
    for (const a of turn.aborts) a.abort()
    for (const s of turn.sockets) s.destroy()
    o.log({ kind: 'revoke', turnId: turn.id, sockets })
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

  const mitmServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 255,
    tls: { cert: leaf.cert, key: leaf.key },
    async fetch(req, server) {
      const leg = legs.get(server.requestIP(req)?.port ?? -1)
      if (!leg || leg.turn.revoked) return new Response('turn revoked', { status: 403 })
      const { turn, host } = leg
      const url = new URL(req.url)
      const headers = new Headers(req.headers)
      for (const h of dropped) headers.delete(h)
      const authorization = authorizationFor(host, turn.credentials)
      if (authorization) headers.set('authorization', authorization)
      const abort = new AbortController()
      turn.aborts.add(abort)
      const entry: GatewayLog = {
        kind: 'mitm',
        turnId: turn.id,
        host,
        port: 443,
        method: req.method,
        path: url.pathname,
      }
      try {
        const res = await fetch(
          `${o.upstreams?.[host] ?? `https://${host}`}${url.pathname}${url.search}`,
          {
            method: req.method,
            headers,
            body: req.body,
            redirect: 'manual',
            signal: abort.signal,
            duplex: 'half',
          },
        )
        o.log({ ...entry, status: res.status })
        const out = new Headers(res.headers)
        for (const h of ['content-encoding', 'content-length', 'connection', 'transfer-encoding'])
          out.delete(h)
        return new Response(res.body, { status: res.status, headers: out })
      } catch {
        o.log({ ...entry, status: 502 })
        return new Response('upstream error', { status: 502 })
      } finally {
        turn.aborts.delete(abort)
      }
    },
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
    const dest = await resolveDest(o, url.hostname, port)
    if (turn.revoked || req.socket.destroyed) return
    if (!dest) {
      o.log({ kind: 'deny', status: 403, host: url.hostname, port })
      req.socket.end(closeWith('403 Forbidden'))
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
      o.log({
        kind: 'http',
        turnId: turn.id,
        host: url.hostname,
        port,
        method: req.method,
        path: url.pathname,
        status: 502,
      })
      req.socket.end(closeWith('502 Bad Gateway'))
      return
    }
    upstream.on('socket', (s) => track(turn, s))
    upstream.on('response', (r) => {
      o.log({
        kind: 'http',
        turnId: turn.id,
        host: url.hostname,
        port,
        method: req.method,
        path: url.pathname,
        status: r.statusCode,
      })
      res.writeHead(r.statusCode ?? 502, r.headers)
      r.pipe(res)
    })
    upstream.on('error', () => {
      if (!res.headersSent) {
        o.log({
          kind: 'http',
          turnId: turn.id,
          host: url.hostname,
          port,
          method: req.method,
          path: url.pathname,
          status: 502,
        })
        res.writeHead(502).end()
      } else res.destroy()
    })
    req.pipe(upstream)
  })

  server.on('connect', async (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on('error', () => {})
    const target = splitTarget(req.url ?? '', 443)
    const turn = turnOf(req.headers['proxy-authorization'])
    if (!turn) {
      o.log({ kind: 'deny', status: 407, ...target })
      client.end(deny407)
      return
    }
    if (!target.host || !validPort(target.port)) {
      o.log({ kind: 'deny', status: 400 })
      client.end(closeWith('400 Bad Request'))
      return
    }
    const mitm = isMitmHost(target.host) && target.port === 443 ? target.host : undefined
    track(turn, client)
    const dest = mitm
      ? { host: '127.0.0.1', port: mitmServer.port! }
      : await resolveDest(o, target.host, target.port)
    if (turn.revoked || client.destroyed) return
    if (!dest) {
      o.log({ kind: 'deny', status: 403, ...target })
      client.end(closeWith('403 Forbidden'))
      return
    }
    let upstream: Socket
    try {
      upstream = connect(dest.port, dest.host)
    } catch {
      client.end(closeWith('502 Bad Gateway'))
      return
    }
    track(turn, upstream)
    let established = false
    upstream.on('connect', () => {
      established = true
      if (mitm) {
        const p = upstream.localPort!
        legs.set(p, { turn, host: mitm })
        upstream.once('close', () => legs.delete(p))
      }
      o.log({ kind: mitm ? 'mitm' : 'tunnel', turnId: turn.id, ...target })
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    upstream.on('error', () => {
      if (!established) client.end(closeWith('502 Bad Gateway'))
    })
    const closeBoth = () => (client.destroy(), upstream.destroy())
    client.on('close', closeBoth)
    upstream.on('close', closeBoth)
  })

  const port = await listen(server, o.port)

  const stop = () => {
    for (const token of tokens.keys()) revokeTurn(token)
    server.close()
    server.closeAllConnections()
    void mitmServer.stop(true)
  }

  const gateway: CredentialGateway = {
    port,
    register: ({ token, turnId, agent }) =>
      Effect.sync(() => {
        revokeTurn(token)
        tokens.set(token, {
          id: turnId,
          credentials: o.credentials.get(agent) ?? {},
          sockets: new Set(),
          aborts: new Set(),
          revoked: false,
        })
      }),
    revoke: (token) => Effect.sync(() => revokeTurn(token)),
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
