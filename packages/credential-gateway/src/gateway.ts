import { timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { once } from 'node:events'
import {
  type ClientRequest,
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as httpRequest,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, connect as netConnect, isIP, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { pipeline } from 'node:stream'
import { connect as tlsConnect, TLSSocket } from 'node:tls'

import type { Attachment, Credential, HostPortKey } from '@kurumi/connections/model'

import { type Ca, issueLeaf } from './ca.ts'

type RefusalReason = 'denied-host' | 'internal-address' | 'internal-api'

export type GatewayEvent =
  | {
      readonly kind: 'refused'
      readonly status: 400 | 403 | 407
      readonly host?: string
      readonly port?: number
      readonly reason?: RefusalReason
    }
  | { readonly kind: 'tunneled'; readonly host: string; readonly port: number }
  | {
      readonly kind: 'sent' | 'failed'
      readonly connection?: string
      readonly host: string
      readonly port: number
      readonly method: string
      readonly path: string
      readonly status?: number
    }

export type GatewayOptions = {
  readonly ca: Ca
  readonly tmpDir: string
  readonly proxyToken: string
  readonly socketPath: string
  readonly credentials: ReadonlyMap<HostPortKey, Credential>
  readonly log?: (event: GatewayEvent) => void
  /** 宛先の代わりに繋ぐ上流の基底 URL。名前を引かず、Internal Address の検査も通さないので、Host が自分の口にだけ使う */
  readonly upstreams?: Readonly<Record<HostPortKey, string>>
  readonly deniedHosts: ReadonlySet<string>
  /** この名前（port なし）への要求を、どの port でも断る */
  readonly refusedInternalApi?: string
  /** 出たら、待ち受けと開いた中継をその場で止める。起動の前に出ていれば、待ち受けを始めず失敗する */
  readonly revoked?: AbortSignal
  /** 試験だけが渡す */
  readonly lookup?: (host: string) => Promise<readonly Address[]>
}

type Address = { readonly address: string; readonly family: number }

type Route =
  | { readonly kind: 'override'; readonly base: URL }
  | { readonly kind: 'checked'; readonly addresses: readonly Address[] }

export type CredentialGateway = { readonly stop: () => void }

type Tunnel = Target & { readonly credential: Credential; readonly route: Route }

const dropped = [
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'upgrade',
]

const deny407 =
  'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="kurumi"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'

const refusalHeader = 'x-kurumi-refused'

/** `curl -v` が断った理由を見せられるよう、理由を header に載せる */
const closeWith = (status: string, reason?: RefusalReason) =>
  `HTTP/1.1 ${status}\r\n${reason ? `${refusalHeader}: ${reason}\r\n` : ''}Content-Length: 0\r\nConnection: close\r\n\r\n`

const attach = (headers: IncomingHttpHeaders, a: Attachment, secret: string) => {
  if (a.kind === 'header') headers[a.header] = `${a.prefix}${secret}`
  else headers.authorization = `Basic ${Buffer.from(`${a.username}:${secret}`).toString('base64')}`
}

type Target = { readonly host: string; readonly port: number }

const normalizeHost = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.+$/, '')

const parseTarget = (target: string): Target | undefined => {
  const i = target.lastIndexOf(':')
  const port = Number(target.slice(i + 1))
  const host = normalizeHost(target.slice(0, i))
  return i > 0 && Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : undefined
}

// IPv4 の番地は、同じ BlockList の `::ffff:0:0/96` に IPv4 写しとして当たってしまうので、版ごとに分ける。
const internal4 = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['192.0.0.0', 24],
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
internal6.addSubnet('64:ff9b:1::', 48, 'ipv6')
internal6.addSubnet('::ffff:0:0:0', 96, 'ipv6')
internal6.addSubnet('2001::', 32, 'ipv6')
internal6.addSubnet('fec0::', 10, 'ipv6')
internal6.addSubnet('100::', 64, 'ipv6')
internal6.addSubnet('2002::', 16, 'ipv6')
internal6.addSubnet('ff00::', 8, 'ipv6')

// インターフェースは増減するので、繋ぐたびに読む。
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

const isInternalAddress = (address: string, family: number) => {
  const type = family === 6 ? 'ipv6' : 'ipv4'
  return (
    address.includes('%') ||
    address === '255.255.255.255' ||
    (type === 'ipv6' ? internal6 : internal4).check(address, type) ||
    isOnHostNetwork(address, type)
  )
}

const connectTimeoutMs = 10_000

const listen = (server: ReturnType<typeof createServer>, socketPath: string) =>
  new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })

const bodyFraming = new Set(['content-length', 'transfer-encoding'])

const withoutHopHeaders = (req: IncomingMessage) => {
  const headers: IncomingHttpHeaders = { ...req.headers }
  const listed = (req.headers.connection ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => !bodyFraming.has(h))
  for (const h of [...dropped, ...listed]) delete headers[h]
  return headers
}

const overridden = (base: URL, path: string, method: string, headers: IncomingHttpHeaders) =>
  (base.protocol === 'http:' ? httpRequest : httpsRequest)({
    host: base.hostname,
    port: base.port,
    path: `${base.pathname.replace(/\/$/, '')}${path}`,
    method,
    headers,
    agent: false,
  })

type Admission =
  | { readonly ok: true; readonly route: Route }
  | { readonly ok: false; readonly reason?: RefusalReason }

export const startCredentialGateway = async (o: GatewayOptions): Promise<CredentialGateway> => {
  o.revoked?.throwIfAborted()
  const log = o.log ?? (() => {})
  const deniedHosts = new Set([...o.deniedHosts].map(normalizeHost))
  const refusedInternalApi =
    o.refusedInternalApi === undefined ? undefined : normalizeHost(o.refusedInternalApi)
  const resolve = o.lookup ?? ((host: string) => dnsLookup(host, { all: true }))
  const sockets = new Set<Socket>()
  const upstreams = new Set<ClientRequest>()
  const tunnels = new WeakMap<object, Tunnel>()
  const leaves = new Map<string, ReturnType<typeof issueLeaf>>()
  let stopped = false

  const authorized = (req: IncomingMessage) => {
    const auth = req.headers['proxy-authorization'] ?? ''
    if (!/^basic /i.test(auth)) return false
    const decoded = Buffer.from(auth.slice(6), 'base64').toString()
    const given = Buffer.from(decoded.slice(decoded.indexOf(':') + 1))
    const expected = Buffer.from(o.proxyToken)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  const leafFor = (host: string) => {
    let leaf = leaves.get(host)
    if (!leaf) {
      leaf = issueLeaf(o.ca, [host], o.tmpDir)
      leaves.set(host, leaf)
      leaf.catch(() => leaves.delete(host))
    }
    return leaf
  }

  // 繋ぐ番地はこの結果から選び、引き直さない（DNS rebinding を避ける）。
  const admit = async (t: Target): Promise<Admission> => {
    if (t.host === refusedInternalApi) return { ok: false, reason: 'internal-api' }
    if (deniedHosts.has(t.host)) return { ok: false, reason: 'denied-host' }
    const override = o.upstreams?.[`${t.host}:${t.port}`]
    if (override !== undefined)
      return { ok: true, route: { kind: 'override', base: new URL(override) } }
    let addresses: readonly Address[]
    try {
      addresses = await resolve(t.host)
    } catch {
      return { ok: false }
    }
    if (addresses.length === 0) return { ok: false }
    if (addresses.some((a) => isInternalAddress(a.address, a.family)))
      return { ok: false, reason: 'internal-address' }
    return { ok: true, route: { kind: 'checked', addresses } }
  }

  const dial = async (route: Route, port: number): Promise<Socket> => {
    const [addresses, to] =
      route.kind === 'override'
        ? [[{ address: route.base.hostname, family: 4 }], Number(route.base.port)]
        : [route.addresses, port]
    let last: unknown = new Error('no address')
    for (const a of addresses) {
      if (stopped) break
      const socket = netConnect({ host: a.address, port: to })
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.on('error', () => {})
      socket.setTimeout(connectTimeoutMs, () => socket.destroy(new Error('connect timeout')))
      try {
        await new Promise<void>((ok, fail) => {
          socket.once('connect', ok)
          socket.once('error', fail)
        })
        socket.setTimeout(0)
        return socket
      } catch (e) {
        last = e
        socket.destroy()
      }
    }
    throw last
  }

  type Event = {
    readonly connection?: string
    readonly host: string
    readonly port: number
    readonly method: string
    readonly path: string
  }

  const relay = async (
    req: IncomingMessage,
    res: ServerResponse,
    event: Event,
    open: (signal: AbortSignal) => Promise<ClientRequest>,
  ) => {
    let upstream: ClientRequest | undefined
    let gone = false
    const cancel = new AbortController()
    res.once('close', () => {
      gone = true
      cancel.abort()
      upstream?.destroy()
    })
    try {
      upstream = await open(cancel.signal)
    } catch {
      log({ kind: 'failed', ...event })
      if (!gone) res.writeHead(502, { connection: 'close' }).end()
      return
    }
    if (gone || stopped) {
      upstream.destroy()
      return
    }
    const request = upstream
    upstreams.add(request)
    request.once('close', () => upstreams.delete(request))
    request.on('response', (r) => {
      log({ kind: 'sent', ...event, status: r.statusCode })
      const out = { ...r.headers }
      for (const h of ['connection', 'keep-alive', 'transfer-encoding']) delete out[h]
      res.writeHead(r.statusCode ?? 502, out)
      pipeline(r, res, () => {})
    })
    request.on('error', () => {
      log({ kind: 'failed', ...event })
      if (res.headersSent) res.destroy()
      else res.writeHead(502, { connection: 'close' }).end()
    })
    pipeline(req, request, () => {})
  }

  const forward = (req: IncomingMessage, res: ServerResponse, t: Tunnel) => {
    const path = req.url ?? ''
    const method = req.method ?? 'GET'
    const event = {
      connection: t.credential.connection,
      host: t.host,
      port: t.port,
      method,
      path: path.split('?')[0]!,
    }
    // 絶対形式の request-target は、上流が authority で振り分けると、確かめていない宛先に秘密が届く
    if (!path.startsWith('/')) {
      log({ kind: 'refused', status: 400, host: t.host, port: t.port })
      res.writeHead(400, { connection: 'close' }).end()
      return
    }
    const headers = withoutHopHeaders(req)
    attach(headers, t.credential.attach, t.credential.secret)
    headers.host = t.port === 443 ? t.host : `${t.host}:${t.port}`
    void relay(req, res, event, async (signal) => {
      if (t.route.kind === 'override') return overridden(t.route.base, path, method, headers)
      // host も検査した番地にし、createConnection が無視されても名前を引き直させない
      const raw = await dial(t.route, t.port)
      const socket = tlsConnect({
        socket: raw,
        host: t.host,
        ...(isIP(t.host) ? {} : { servername: t.host }),
      })
      try {
        await once(socket, 'secureConnect', { signal })
      } catch (e) {
        socket.destroy()
        raw.destroy()
        throw e
      }
      return httpsRequest({
        host: raw.remoteAddress,
        port: t.port,
        path,
        method,
        headers,
        createConnection: () => socket,
      })
    })
  }

  const inner = createServer((req, res) => {
    const t = tunnels.get(req.socket)
    if (t) forward(req, res, t)
    else res.writeHead(400, { connection: 'close' }).end()
  })

  const server = createServer(async (req, res) => {
    const reject = (
      status: 400 | 403 | 407,
      extra: Omit<GatewayEvent & { kind: 'refused' }, 'kind' | 'status'> = {},
    ) => {
      log({ kind: 'refused', status, ...extra })
      const line = status === 400 ? '400 Bad Request' : '403 Forbidden'
      req.socket.end(status === 407 ? deny407 : closeWith(line, extra.reason))
      res.destroy()
    }
    if (!authorized(req)) return reject(407)
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      return reject(403)
    }
    if (url.protocol !== 'http:') return reject(400)
    const target = {
      host: normalizeHost(url.hostname),
      port: url.port === '' ? 80 : Number(url.port),
    }
    const admission = await admit(target)
    if (!admission.ok)
      return reject(403, { ...target, ...(admission.reason && { reason: admission.reason }) })
    const method = req.method ?? 'GET'
    const path = `${url.pathname}${url.search}`
    const headers = withoutHopHeaders(req)
    const { route } = admission
    void relay(req, res, { ...target, method, path: url.pathname }, async () => {
      if (route.kind === 'override') return overridden(route.base, path, method, headers)
      // host も検査した番地にし、createConnection が無視されても名前を引き直させない
      const socket = await dial(route, target.port)
      return httpRequest({
        host: socket.remoteAddress,
        port: target.port,
        path,
        method,
        headers,
        createConnection: () => socket,
      })
    })
  })

  server.on('connect', async (req: IncomingMessage, client: Socket, head: Buffer) => {
    client.on('error', () => {})
    if (!authorized(req)) {
      log({ kind: 'refused', status: 407 })
      client.end(deny407)
      return
    }
    const target = parseTarget(req.url ?? '')
    if (!target) {
      log({ kind: 'refused', status: 400 })
      client.end(closeWith('400 Bad Request'))
      return
    }
    const credential = o.credentials.get(`${target.host}:${target.port}`)
    // http の server が渡すソケットは半開きを許し、TLS で解く道には利用側の EOF の後に送信を閉じる者がいない
    if (credential) client.allowHalfOpen = false
    sockets.add(client)
    client.once('close', () => sockets.delete(client))
    const admission = await admit(target)
    if (!admission.ok) {
      log({
        kind: 'refused',
        status: 403,
        ...target,
        ...(admission.reason && { reason: admission.reason }),
      })
      client.end(closeWith('403 Forbidden', admission.reason))
      return
    }
    if (!credential) {
      let upstream: Socket
      try {
        upstream = await dial(admission.route, target.port)
      } catch {
        client.end(closeWith('502 Bad Gateway'))
        return
      }
      if (stopped || client.destroyed) {
        upstream.destroy()
        return
      }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) client.unshift(head)
      log({ kind: 'tunneled', ...target })
      client.pipe(upstream)
      upstream.pipe(client)
      client.once('close', () => upstream.destroy())
      upstream.once('close', () => client.destroy())
      return
    }
    const { route } = admission
    let leaf: Awaited<ReturnType<typeof issueLeaf>>
    try {
      leaf = await leafFor(target.host)
    } catch {
      client.end(closeWith('502 Bad Gateway'))
      return
    }
    if (stopped || client.destroyed) return
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) client.unshift(head)
    const tls = new TLSSocket(client, { isServer: true, cert: leaf.cert, key: leaf.key })
    tls.on('error', () => client.destroy())
    tunnels.set(tls, { ...target, credential, route })
    inner.emit('connection', tls)
  })

  let listening = false
  const stop = () => {
    stopped = true
    for (const s of sockets) s.destroy()
    for (const u of upstreams) u.destroy()
    if (listening) server.close()
    listening = false
    server.closeAllConnections()
    inner.close()
  }
  // 待ち受けの途中に出た合図は、待ち受けが済んでから止める（起動は終わるが、何も受け付けない）
  o.revoked?.addEventListener('abort', stop, { once: true })
  await listen(server, o.socketPath)
  listening = true
  if (stopped || o.revoked?.aborted) stop()
  return { stop }
}
