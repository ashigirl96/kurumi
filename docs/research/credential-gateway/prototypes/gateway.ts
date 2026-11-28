// PROTOTYPE, throwaway. Credential Gateway as an HTTP CONNECT proxy inside the host process.
// MITM hosts are TLS-terminated by a loopback Bun.serve with per-host SNI certs; every other host is a blind tunnel.
import { connect, createServer, type Socket } from 'node:net'

export type GatewayOptions = {
  port: number
  hostname: string
  mitm: Record<string, { upstream: string; credential: string }>
  certs: Record<string, { cert: string; key: string }>
  /** "name:port" -> "ip:port", so fake passthrough names need no DNS */
  resolve?: Record<string, string>
  log?: (e: Record<string, unknown>) => void
}

type Turn = { name: string; sockets: Set<Socket>; aborts: Set<AbortController> }

const hopHeaders = ['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'upgrade', 'accept-encoding', 'authorization']

export const startGateway = (o: GatewayOptions) => {
  const log = o.log ?? ((e) => console.log(JSON.stringify({ at: new Date().toISOString(), ...e })))
  const turns = new Map<string, Turn>()
  // The MITM leg reaches Bun.serve over loopback; its source port is the only link back to the CONNECT (turn, target).
  const inner = new Map<number, { turn: Turn; host: string }>()

  const register = (token: string, name: string) => void turns.set(token, { name, sockets: new Set(), aborts: new Set() })
  const revoke = (token: string) => {
    const t = turns.get(token)
    turns.delete(token)
    if (!t) return 0
    const n = t.sockets.size
    for (const a of t.aborts) a.abort()
    for (const s of t.sockets) s.destroy()
    log({ event: 'revoke', turn: t.name, socketsDestroyed: n, abortedFetches: t.aborts.size })
    return n
  }
  const track = (t: Turn, s: Socket) => {
    t.sockets.add(s)
    s.once('close', () => t.sockets.delete(s))
  }

  const mitmServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 255,
    tls: Object.entries(o.certs).map(([serverName, c]) => ({ serverName, ...c })),
    async fetch(req, server) {
      const leg = inner.get(server.requestIP(req)?.port ?? -1)
      if (!leg || ![...turns.values()].includes(leg.turn)) return new Response('turn revoked', { status: 403 })
      const url = new URL(req.url)
      // Route by the CONNECT target, never by the Host header the container chose inside TLS.
      const route = o.mitm[leg.host]!
      const headers = new Headers(req.headers)
      for (const h of hopHeaders) headers.delete(h)
      headers.set('authorization', `Bearer ${route.credential}`)
      const abort = new AbortController()
      leg.turn.aborts.add(abort)
      try {
        const res = await fetch(`${route.upstream}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          body: req.body,
          redirect: 'manual',
          signal: abort.signal,
          duplex: 'half',
        } as RequestInit)
        log({ turn: leg.turn.name, kind: 'mitm', host: leg.host, hostHeader: url.hostname, method: req.method, path: url.pathname, status: res.status })
        const out = new Headers(res.headers)
        for (const h of ['content-encoding', 'content-length', 'connection', 'transfer-encoding']) out.delete(h)
        return new Response(res.body, { status: res.status, headers: out })
      } catch (error) {
        log({ turn: leg.turn.name, kind: 'mitm', host: leg.host, error: String(error) })
        return new Response('upstream error', { status: 502 })
      }
    },
  })

  const server = createServer((client) => {
    client.on('error', () => {})
    let buf = Buffer.alloc(0)
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) return void (buf.length > 16384 && client.destroy())
      client.off('data', onData)
      client.pause()
      const [line = '', ...lines] = buf.subarray(0, end).toString('latin1').split('\r\n')
      const rest = buf.subarray(end + 4)
      const [method, target = ''] = line.split(' ')
      const auth = lines.find((h) => /^proxy-authorization:/i.test(h))?.replace(/^[^:]*:\s*/, '') ?? ''
      const token = /^basic /i.test(auth) ? Buffer.from(auth.slice(6), 'base64').toString().replace(/^[^:]*:/, '') : ''
      const turn = turns.get(token)
      const from = `${client.remoteAddress}:${client.remotePort}`
      if (method !== 'CONNECT') {
        log({ kind: 'deny', status: 405, method, from })
        return void client.end('HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      }
      if (!turn) {
        log({ kind: 'deny', status: 407, target, from, hadAuth: auth !== '' })
        return void client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="kurumi"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      }
      const host = target.slice(0, target.lastIndexOf(':'))
      const port = Number(target.slice(target.lastIndexOf(':') + 1))
      const isMitm = host in o.mitm && port === 443
      const [dHost, dPort] = (o.resolve?.[target] ?? target).split(/:(?=\d+$)/)
      const upstream = isMitm ? connect(mitmServer.port!, '127.0.0.1') : connect(Number(dPort), dHost!)
      track(turn, client)
      track(turn, upstream)
      let established = false
      upstream.on('connect', () => {
        established = true
        if (isMitm) {
          const p = upstream.localPort!
          inner.set(p, { turn, host })
          upstream.once('close', () => inner.delete(p))
        }
        log({ turn: turn.name, kind: isMitm ? 'mitm-connect' : 'tunnel', target, from })
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (rest.length) upstream.write(rest)
        client.pipe(upstream).pipe(client)
        client.resume()
      })
      upstream.on('error', (e) => {
        if (!established) client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        log({ turn: turn.name, kind: 'upstream-error', target, error: (e as NodeJS.ErrnoException).code ?? String(e) })
      })
      const close = () => (client.destroy(), upstream.destroy())
      client.on('close', close)
      upstream.on('close', close)
    }
    client.on('data', onData)
  })
  server.listen(o.port, o.hostname)

  return {
    register,
    revoke,
    stop: () => {
      for (const token of [...turns.keys()]) revoke(token)
      server.close()
      mitmServer.stop(true)
    },
  }
}

// Child-process mode, so the host-SIGKILL test can kill the gateway alone.
if (import.meta.main) {
  const opts = JSON.parse(process.env['GW_OPTS'] ?? '{}')
  delete process.env['GW_OPTS']
  const certs = Object.fromEntries(
    Object.entries(opts.certFiles as Record<string, { cert: string; key: string }>).map(([h, f]) => [h, { cert: Bun.file(f.cert), key: Bun.file(f.key) }]),
  ) as unknown as GatewayOptions['certs']
  const gw = startGateway({ ...opts, certs })
  for (const [token, name] of Object.entries(opts.tokens as Record<string, string>)) gw.register(token, name)
  console.log('READY')
}
