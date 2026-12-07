import { timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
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
import { TLSSocket } from 'node:tls'

import type { Attachment, Credential, HostPortKey } from '@kurumi/connections/model'

import { type Ca, issueLeaf } from './ca.ts'

type RefusalReason = 'denied-host' | 'internal-address'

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
  readonly proxyToken: string
  readonly credentials: ReadonlyMap<HostPortKey, Credential>
  readonly log?: (event: GatewayEvent) => void
  /** 試験だけが渡す。値は宛先の代わりに送る上流の基底 URL */
  readonly upstreams?: Readonly<Record<HostPortKey, string>>
  /** 正規化済みの名前（小文字、末尾の点と IPv6 の括弧なし）。名前が一致する要求を断る */
  readonly deniedHosts: ReadonlySet<string>
  /** 試験だけが渡す。名前を引く処理の差し替え */
  readonly lookup?: (host: string) => Promise<readonly Address[]>
}

type Address = { readonly address: string; readonly family: number }

type Route =
  | { readonly kind: 'override'; readonly base: URL }
  | { readonly kind: 'checked'; readonly addresses: readonly Address[] }

export type CredentialGateway = { readonly port: number; readonly stop: () => void }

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

const closeWith = (status: string) =>
  `HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`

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

// 自分の公開の番地は知らないので、ルーターが折り返す環境では、公開 IP を経て port 転送した LAN の機器に届きうる。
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

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const a = server.address()
      if (a !== null && typeof a === 'object') resolve(a.port)
      else reject(new Error('no address'))
    })
  })

const withoutHopHeaders = (req: IncomingMessage) => {
  const headers: IncomingHttpHeaders = { ...req.headers }
  // 本文の区切りは、Connection で名指されても消さない
  const listed = (req.headers.connection ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== 'content-length' && h !== 'transfer-encoding')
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
  const log = o.log ?? (() => {})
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
      leaf = issueLeaf(o.ca, [host])
      leaves.set(host, leaf)
      leaf.catch(() => leaves.delete(host))
    }
    return leaf
  }

  // 宛先の名前を 1 回だけ引いて検査する。繋ぐ番地はこの結果から選び、引き直さない（DNS rebinding を避ける）。
  const admit = async (t: Target): Promise<Admission> => {
    if (o.deniedHosts.has(t.host)) return { ok: false, reason: 'denied-host' }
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

  // 検査した番地を resolver の順に試し、最初に繋がったものを使う。IPv6 の経路が無いホストでも IPv4 で届く。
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

  // Bun の http.request は createConnection の socket を使わず host へ自分で繋ぐので、繋がった番地を 1 つに絞り、
  // その IP の literal を host に渡す（名前を引き直させない）。
  const reach = async (route: Route, port: number): Promise<Route & { kind: 'checked' }> => {
    const probe = await dial(route, port)
    const address = probe.remoteAddress ?? ''
    const family = probe.remoteFamily === 'IPv6' ? 6 : 4
    probe.destroy()
    return { kind: 'checked', addresses: [{ address, family }] }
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
    open: () => Promise<ClientRequest>,
  ) => {
    let upstream: ClientRequest | undefined
    let gone = false
    // 利用側が切れたら、上流への要求も止める
    res.once('close', () => {
      gone = true
      upstream?.destroy()
    })
    try {
      upstream = await open()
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
      // 上流が途中で切れたら、利用側の接続も切って待たせない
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
    void relay(req, res, event, async () => {
      if (t.route.kind === 'override') return overridden(t.route.base, path, method, headers)
      return httpsRequest({
        host: t.route.addresses[0]!.address,
        port: t.port,
        path,
        method,
        headers,
        agent: false,
        ...(isIP(t.host) ? {} : { servername: t.host }),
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
      req.socket.end(status === 407 ? deny407 : closeWith(line))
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
      const [pinned] = (await reach(route, target.port)).addresses
      return httpRequest({
        host: pinned!.address,
        port: target.port,
        path,
        method,
        headers,
        agent: false,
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
      client.end(closeWith('403 Forbidden'))
      return
    }
    const credential = o.credentials.get(`${target.host}:${target.port}`)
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
    let route = admission.route
    let leaf: Awaited<ReturnType<typeof issueLeaf>>
    try {
      if (route.kind === 'checked') route = await reach(route, target.port)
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

  const port = await listen(server)
  return {
    port,
    stop: () => {
      stopped = true
      for (const s of sockets) s.destroy()
      for (const u of upstreams) u.destroy()
      server.close()
      server.closeAllConnections()
      inner.close()
    },
  }
}
