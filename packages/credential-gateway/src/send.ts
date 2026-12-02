import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'

import type { Attachment, Credential } from '@kurumi/connections/model'

export type HostPort = { readonly host: string; readonly port: number }

/** 試験だけが渡す。upstreams のキーは 'host:port'、値は上流の基底 URL */
export type UpstreamOverrides = {
  readonly upstreams?: Readonly<Record<string, string>>
  readonly connectTo?: (host: string, port: number) => HostPort | Promise<HostPort>
}

export type SendRequest = {
  readonly destination: HostPort
  readonly method: string
  /** 受け取ったまま送る。畳まない */
  readonly path: string
  /** '' か '?…'。受け取ったまま送る */
  readonly query: string
  readonly headers: Headers
  readonly body: Readable | Uint8Array | null
}

export type SendOptions = UpstreamOverrides & {
  /** 宛先の名前から、検査した IP を引く。断る宛先は undefined */
  readonly resolve: (to: HostPort) => Promise<HostPort | undefined>
}

export type Send = (request: SendRequest, signal: AbortSignal) => Promise<Response>

const noBody = new Set([204, 205, 304])

export class InvalidTarget extends Error {
  constructor() {
    super('the request path must start with /')
  }
}

export class AddressDenied extends Error {
  constructor() {
    super('destination address denied')
  }
}

const field = (credential: Credential | null, name: string) => {
  const value = credential?.[name]
  if (value === undefined) throw new Error(`the credential has no field ${name}`)
  return value
}

/** 付け方の header と replaces を落としてから付ける。attachment が null なら何も触らない */
export const attach = (
  headers: Headers,
  attachment: Attachment | null,
  credential: Credential | null,
): Headers => {
  if (attachment === null) return headers
  const out = new Headers(headers)
  if (attachment.kind === 'header') {
    for (const h of attachment.replaces ?? []) out.delete(h)
    out.set(
      attachment.header,
      attachment.format.replaceAll(/\{(\w+)\}/g, (_, name: string) => field(credential, name)),
    )
  } else
    out.set(
      'authorization',
      `Basic ${Buffer.from(`${attachment.username}:${field(credential, attachment.field)}`).toString('base64')}`,
    )
  return out
}

// fetch は URL として path の `.` と `..` を畳むので、受け取った request-target をそのまま送れる node の request を使う。
// agent: false は、接続を使い回さなければ、切れた接続での送り直しが起きる余地が無いため。
export const makeSend =
  (o: SendOptions): Send =>
  async (r, signal) => {
    // 絶対形式の request-target は、上流が authority で振り分けると、確かめていない宛先に Credential が届く。
    if (!r.path.startsWith('/')) throw new InvalidTarget()
    const { host, port } = r.destination
    const headers = Object.fromEntries(r.headers)
    const override = o.upstreams?.[`${host}:${port}`]
    let send: typeof httpRequest
    let options: RequestOptions
    if (override) {
      const base = new URL(override)
      send = base.protocol === 'https:' ? httpsRequest : httpRequest
      options = {
        host: base.hostname,
        port: base.port,
        path: `${base.pathname.replace(/\/$/, '')}${r.path}${r.query}`,
      }
    } else {
      const dest = await o.resolve(r.destination)
      if (!dest) throw new AddressDenied()
      send = httpsRequest
      options = {
        host: dest.host,
        port: dest.port,
        path: `${r.path}${r.query}`,
        ...(isIP(host) ? {} : { servername: host }),
      }
      headers['host'] = port === 443 ? host : `${host}:${port}`
    }
    return new Promise<Response>((resolve, reject) => {
      const req = send({ ...options, method: r.method, headers, agent: false, signal })
      req.on('error', reject)
      req.once('response', (res) => {
        const out = new Headers()
        for (let i = 0; i < res.rawHeaders.length; i += 2)
          out.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!)
        for (const h of ['connection', 'keep-alive', 'transfer-encoding']) out.delete(h)
        const status = res.statusCode ?? 502
        resolve(
          new Response(noBody.has(status) ? null : (Readable.toWeb(res) as ReadableStream), {
            status,
            headers: out,
          }),
        )
      })
      if (r.body instanceof Readable) {
        r.body.once('error', (e) => req.destroy(e))
        r.body.pipe(req)
      } else req.end(r.body)
    })
  }
