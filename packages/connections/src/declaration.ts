import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  type Attachment,
  type ConnectorRef,
  type ConnectorRoute,
  type ConnectorTarget,
  type Destination,
  isMethod,
} from './model.ts'

/**
 * Connector Sandbox が `codemode.ts declare` で出す、Kurumi の形の宣言。
 * Connector のコードが作った信頼しない入力なので、`toRoute` が検査してから候補として見せる。
 */
export const Declaration = z.strictObject({
  connector: z.string().max(64),
  auth: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({
      kind: z.literal('header'),
      header: z.string().max(64),
      prefix: z
        .string()
        .max(64)
        .regex(/^[\x21-\x7e]*( [\x21-\x7e]+)* ?$/),
    }),
    z.strictObject({
      kind: z.literal('oauth'),
      scopes: z
        .array(
          z
            .string()
            .max(256)
            .regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/),
        )
        .max(32),
    }),
    z.strictObject({
      kind: z.literal('unsupported'),
      reason: z
        .string()
        .max(200)
        .regex(/^[\x20-\x7e]*$/),
    }),
  ]),
  targets: z.record(
    z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    z.strictObject({
      baseUrl: z.string().max(2048),
      methods: z.array(z.string().max(16)).max(16),
      headers: z.array(z.string().max(64)).max(32),
    }),
  ),
})
export type Declaration = z.infer<typeof Declaration>

const hostRule = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
const headerRule = /^[a-z0-9]+(-[a-z0-9]+)*$/
const basePathRule = /^\/([A-Za-z0-9._~-]+\/)*$/

// Credential を運ぶ、hop-by-hop、method や path を上書きする、付け方を決めるヘッダーは、Connector に許さない。
const credentialHeaders = ['authorization', 'x-api-key', 'api-key']
const forbiddenHeaders = new Set([
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'host',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'transfer-encoding',
  'content-length',
  'accept-encoding',
  'user-agent',
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
  'x-original-url',
  'x-original-uri',
  'x-rewrite-url',
  'x-forwarded-path',
  'x-forwarded-prefix',
  'x-forwarded-uri',
])
const isForbidden = (h: string) => forbiddenHeaders.has(h) || h.startsWith('proxy-')
const isForbiddenInTarget = (h: string) => isForbidden(h) || credentialHeaders.includes(h)

export type RouteCandidate = {
  readonly route: ConnectorRoute
  /** `routes.connector` と一緒に `destinations` へ足す。付け方は宣言の `auth` から来る */
  readonly destinations: readonly Destination[]
  /** OAuth の宣言だけが持つ。Route を足せるのは、これを全部持つ OAuth の Connection だけ */
  readonly oauthScopes?: readonly string[]
}

export type ToRoute =
  | ({ readonly ok: true } & RouteCandidate)
  | { readonly ok: false; readonly reason: string }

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

export const declarationDigest = (d: Declaration) =>
  createHash('sha256')
    .update(JSON.stringify(sortKeys(d)))
    .digest('hex')

const fail = (reason: string): ToRoute => ({ ok: false, reason })

const targetOf = (name: string, t: Declaration['targets'][string], authHeader: string | null) => {
  let url: URL
  try {
    url = new URL(t.baseUrl)
  } catch {
    return `target ${name}: baseUrl is not a URL`
  }
  if (url.protocol !== 'https:') return `target ${name}: only https is allowed`
  if (url.username !== '' || url.password !== '')
    return `target ${name}: baseUrl has user information`
  if (url.search !== '' || url.hash !== '' || t.baseUrl.includes('?') || t.baseUrl.includes('#'))
    return `target ${name}: baseUrl has a query or a fragment`
  if (!hostRule.test(url.hostname))
    return `target ${name}: host ${url.hostname} is not a plain name`
  if (!basePathRule.test(url.pathname))
    return `target ${name}: base path ${url.pathname} is not allowed`
  const port = url.port === '' ? 443 : Number(url.port)
  if (t.methods.length === 0) return `target ${name}: no methods`
  const accepted = t.methods.filter(isMethod)
  if (accepted.length !== t.methods.length) return `target ${name}: a method is not allowed`
  const headers = new Set<string>()
  for (const h of t.headers) {
    if (!headerRule.test(h)) return `target ${name}: header ${h} must be lower case`
    if (isForbiddenInTarget(h) || h === authHeader)
      return `target ${name}: header ${h} is not allowed`
    headers.add(h)
  }
  return {
    host: url.hostname,
    port,
    basePath: url.pathname,
    methods: [...new Set(accepted)],
    headers: [...headers],
  } satisfies ConnectorTarget
}

/** 純粋な関数。宣言を、保管の形（Route と宛先）にするか、理由を付けて断る */
export const toRoute = (ref: ConnectorRef, raw: unknown): ToRoute => {
  const parsed = Declaration.safeParse(raw)
  if (!parsed.success) return fail('the declaration has an unknown shape')
  const d = parsed.data
  if (d.connector !== ref.name) return fail(`the declaration names ${d.connector}, not ${ref.name}`)
  if (d.auth.kind === 'unsupported')
    return fail(`the connector authenticates in a way Kurumi cannot attach (${d.auth.reason})`)
  let attach: Attachment | null = null
  if (d.auth.kind === 'oauth')
    attach = { kind: 'header', header: 'authorization', format: 'Bearer {value}' }
  if (d.auth.kind === 'header') {
    const header = d.auth.header
    if (!headerRule.test(header) || isForbidden(header))
      return fail(`attachment header ${header} is invalid`)
    if (/[{}\r\n\p{Cc}]/u.test(d.auth.prefix))
      return fail('the attachment prefix is not one plain line')
    attach = { kind: 'header', header, format: `${d.auth.prefix}{value}` }
  }
  const names = Object.keys(d.targets)
  if (names.length === 0) return fail('the connector declares no destination')
  const targets: Record<string, ConnectorTarget> = {}
  const destinations: Destination[] = []
  for (const name of names.toSorted()) {
    const t = targetOf(name, d.targets[name]!, attach?.kind === 'header' ? attach.header : null)
    if (typeof t === 'string') return fail(t)
    targets[name] = t
    if (!destinations.some((x) => x.host === t.host && x.port === t.port))
      destinations.push({ host: t.host, port: t.port, attach })
  }
  return {
    ok: true,
    route: { connector: ref, declaration: declarationDigest(d), targets },
    destinations,
    ...(d.auth.kind === 'oauth' ? { oauthScopes: d.auth.scopes } : {}),
  }
}
