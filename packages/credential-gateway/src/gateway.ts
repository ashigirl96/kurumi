import { timingSafeEqual } from 'node:crypto'
import {
  type ClientRequest,
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as httpRequest,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type Socket } from 'node:net'
import { pipeline } from 'node:stream'
import { TLSSocket } from 'node:tls'

import type { Attachment, Credential, HostPortKey } from '@kurumi/connections/model'

import { type Ca, issueLeaf } from './ca.ts'

export type GatewayEvent =
  | {
      readonly kind: 'refused'
      readonly status: 400 | 403 | 407
      readonly host?: string
      readonly port?: number
    }
  | {
      readonly kind: 'sent' | 'failed'
      readonly connection: string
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
}

export type CredentialGateway = { readonly port: number; readonly stop: () => void }

type Tunnel = Target & { readonly credential: Credential }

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

const parseTarget = (target: string): Target | undefined => {
  const i = target.lastIndexOf(':')
  const port = Number(target.slice(i + 1))
  const host = target.slice(0, i).toLowerCase()
  return i > 0 && Number.isInteger(port) && port >= 1 && port <= 65535 ? { host, port } : undefined
}

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const a = server.address()
      if (a !== null && typeof a === 'object') resolve(a.port)
      else reject(new Error('no address'))
    })
  })

export const startCredentialGateway = async (o: GatewayOptions): Promise<CredentialGateway> => {
  const log = o.log ?? (() => {})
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
    const headers: IncomingHttpHeaders = { ...req.headers }
    // 本文の区切りは、Connection で名指されても消さない
    const listed = (req.headers.connection ?? '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h !== 'content-length' && h !== 'transfer-encoding')
    for (const h of [...dropped, ...listed]) delete headers[h]
    attach(headers, t.credential.attach, t.credential.secret)
    headers.host = t.port === 443 ? t.host : `${t.host}:${t.port}`
    const override = o.upstreams?.[`${t.host}:${t.port}`]
    const base = override === undefined ? undefined : new URL(override)
    const upstream = (base?.protocol === 'http:' ? httpRequest : httpsRequest)({
      ...(base
        ? {
            host: base.hostname,
            port: base.port,
            path: `${base.pathname.replace(/\/$/, '')}${path}`,
          }
        : { host: t.host, port: t.port, path, ...(isIP(t.host) ? {} : { servername: t.host }) }),
      method,
      headers,
      agent: false,
    })
    upstreams.add(upstream)
    upstream.once('close', () => upstreams.delete(upstream))
    upstream.on('response', (r) => {
      log({ kind: 'sent', ...event, status: r.statusCode })
      const out = { ...r.headers }
      for (const h of ['connection', 'keep-alive', 'transfer-encoding']) delete out[h]
      res.writeHead(r.statusCode ?? 502, out)
      // 上流が途中で切れたら、利用側の接続も切って待たせない
      pipeline(r, res, () => {})
    })
    // 利用側が切れたら、上流への要求も止める
    res.once('close', () => upstream.destroy())
    upstream.on('error', () => {
      log({ kind: 'failed', ...event })
      if (res.headersSent) res.destroy()
      else res.writeHead(502, { connection: 'close' }).end()
    })
    pipeline(req, upstream, () => {})
  }

  const inner = createServer((req, res) => {
    const t = tunnels.get(req.socket)
    if (t) forward(req, res, t)
    else res.writeHead(400, { connection: 'close' }).end()
  })

  const server = createServer((req, res) => {
    const status = authorized(req) ? 403 : 407
    log({ kind: 'refused', status })
    req.socket.end(status === 407 ? deny407 : closeWith('403 Forbidden'))
    res.destroy()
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
    if (!credential) {
      log({ kind: 'refused', status: 403, ...target })
      client.end(closeWith('403 Forbidden'))
      return
    }
    sockets.add(client)
    client.once('close', () => sockets.delete(client))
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
    tunnels.set(tls, { ...target, credential })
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
