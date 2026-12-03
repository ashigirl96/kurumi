import { attach } from '@kurumi/connections/attach'
import { hashTools, mcpUrlOf, parseMcpUrl, rpcResponse, toolPage } from '@kurumi/connections/mcp'
import { setMcpRoute } from '@kurumi/connections/mcp-store'
import {
  type Connection,
  type McpProtocol,
  type McpRoute,
  isMcpProtocol,
  mcpProtocols,
} from '@kurumi/connections/model'
import {
  type Endpoints,
  type OAuthApp,
  type Tokens,
  parseEndpoint,
} from '@kurumi/connections/oauth'
import {
  addOAuthClient,
  addOAuthConnection,
  removeOAuthClient,
} from '@kurumi/connections/oauth-store'
import {
  ConnectionStore,
  exclusive,
  findConnection,
  readCredential,
} from '@kurumi/connections/store'
import type { VerifyFetch } from '@kurumi/connections/verify'
import { Effect } from 'effect'
import { z } from 'zod'

import type { CliDeps } from './cli-types.ts'
import { withStore } from './connection-store.ts'
import type { KurumiHome } from './home.ts'
import { UserError } from './user-error.ts'

type Ctx = { readonly deps: CliDeps; readonly home: KurumiHome }

const maxResponse = 8 * 1024 * 1024
const oneLine = (text: string, max: number) =>
  text
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

const confirmed = async (deps: CliDeps, yes: boolean, question: string) => {
  if (yes) return
  if (!deps.confirm) throw new UserError('confirm what is shown above with --yes')
  if (!(await deps.confirm(question))) throw new UserError('not confirmed')
}

const reach = async (fetchIt: VerifyFetch, url: string, init: Parameters<VerifyFetch>[1]) => {
  const response = await fetchIt(url, init).catch((e: unknown) => {
    throw new UserError(
      `could not reach ${new URL(url).host}: ${e instanceof Error ? e.message : String(e)}`,
    )
  })
  const text = await response.text()
  if (text.length > maxResponse) throw new UserError(`${new URL(url).host} answered with too much`)
  return { response, text }
}

const JsonObject = z.looseObject({})

const readJson = (text: string, what: string) => {
  const parsed = (() => {
    try {
      return JsonObject.safeParse(JSON.parse(text))
    } catch {
      return undefined
    }
  })()
  if (!parsed?.success) throw new UserError(`${what} is not a JSON object`)
  return parsed.data
}

type Probed = {
  /** サーバーが選んだ版 */
  readonly protocol: McpProtocol
  readonly tools: ReadonlyMap<string, { hash: string | undefined; description: string }>
}

/**
 * サーバーの道具を、Host と同じ書き方で取り込む（initialize、tools/list）。結果は、利用者が確かめる前の申告である。
 * `authorize` は、確かめた付け方で Credential を付ける。
 */
export const probeMcp = async (
  deps: CliDeps,
  url: McpRoute['url'],
  authorize: (headers: Headers) => Headers,
): Promise<Probed> => {
  let id = 0
  let session: string | undefined
  let protocol: McpProtocol | undefined
  const post = async (message: Record<string, unknown>) => {
    const headers = new Headers({
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'user-agent': 'kurumi',
    })
    if (protocol !== undefined) {
      headers.set('mcp-protocol-version', protocol)
      if (session !== undefined) headers.set('mcp-session-id', session)
    }
    const { response, text } = await reach(deps.fetch, mcpUrlOf(url), {
      method: 'POST',
      headers: authorize(headers),
      redirect: 'manual',
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    })
    if (response.status < 200 || response.status >= 300)
      throw new UserError(
        `${url.host} answered ${String(message['method'])} with status ${response.status}`,
      )
    return { response, text }
  }
  const rpc = async (method: string, params: unknown) => {
    id += 1
    const { response, text } = await post({ id, method, params })
    const found = rpcResponse(response.headers.get('content-type'), text, id)
    if (!found || 'error' in found) throw new UserError(`${url.host} did not answer ${method}`)
    return { result: found.result, response }
  }
  const init = await rpc('initialize', {
    protocolVersion: mcpProtocols[0],
    capabilities: {},
    clientInfo: { name: 'kurumi', version: '1' },
  })
  const version = isObject(init.result) ? init.result['protocolVersion'] : undefined
  if (!isMcpProtocol(version))
    throw new UserError(
      `${url.host} chose the MCP version ${oneLine(String(version), 40)}; Kurumi speaks ${mcpProtocols.join(' and ')}`,
    )
  protocol = version
  const sessionId = init.response.headers.get('mcp-session-id')
  if (sessionId !== null && /^[\x21-\x7e]{1,128}$/.test(sessionId)) session = sessionId
  await post({ method: 'notifications/initialized' })
  const pages = []
  const described = new Map<string, string>()
  let cursor: string | undefined
  for (let n = 0; n < 20; n += 1) {
    const { result } = await rpc('tools/list', cursor === undefined ? {} : { cursor })
    const page = toolPage(result)
    if (!page)
      throw new UserError(`${url.host} answered tools/list in a shape Kurumi does not know`)
    pages.push(page)
    for (const t of page.tools) {
      const description = t['description']
      described.set(
        String(t['name']),
        oneLine(typeof description === 'string' ? description : '', 100),
      )
    }
    cursor = page.nextCursor
    if (cursor === undefined) break
  }
  return {
    protocol: version,
    tools: new Map(
      [...hashTools(pages)].map(([name, hash]) => [
        name,
        { hash, description: described.get(name) ?? '' },
      ]),
    ),
  }
}

const authorizeWith = (
  connection: Connection,
  url: McpRoute['url'],
  credential: Record<string, string> | null,
) => {
  const attachment =
    connection.destinations.find((d) => d.host === url.host && d.port === url.port)?.attach ?? null
  return (headers: Headers) => attach(headers, attachment, credential)
}

/** 見せる。確かめた写しとの比べ方（新しい、変わった、同じ、消えた）を添える */
const showTools = (
  deps: CliDeps,
  url: McpRoute['url'],
  { protocol, tools }: Probed,
  pinned: McpRoute['tools'] | undefined,
) => {
  deps.out(`mcp server\t${mcpUrlOf(url)}\tprotocol ${protocol}`)
  for (const [name, { hash, description }] of [...tools].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    const status =
      hash === undefined
        ? 'unusable (the name appears twice)'
        : pinned === undefined || !Object.hasOwn(pinned, name)
          ? 'new'
          : pinned[name] === hash
            ? 'same'
            : 'changed'
    deps.out(`tool ${name}\t${hash?.slice(0, 12) ?? '-'}\t${status}\t${description}`)
  }
  for (const name of Object.keys(pinned ?? {}))
    if (!tools.has(name)) deps.out(`tool ${name}\t-\tgone`)
}

const routeOf = (url: McpRoute['url'], { protocol, tools }: Probed): McpRoute => ({
  url,
  protocol,
  tools: Object.fromEntries(
    [...tools].flatMap(([name, { hash }]) => (hash === undefined ? [] : [[name, hash]])),
  ),
})

const urlOf = (raw: string) => {
  const parsed = parseMcpUrl(raw)
  if (typeof parsed === 'string') throw new UserError(`invalid MCP URL: ${parsed}`)
  return parsed
}

/** `connection route add <connection> --mcp <URL>`。新しく足すときも、確かめ直すときも同じ。利用者が見て確かめた定義だけが、確かめた写しになる */
export const addMcpRoute = async (
  name: string,
  rawUrl: string,
  yes: boolean,
  { deps, home }: Ctx,
) => {
  const url = urlOf(rawUrl)
  const connection = await withStore(home, deps.places, 'create', findConnection({ name }))
  if (!connection) throw new UserError(`no connection named ${name}`)
  if (!connection.destinations.some((d) => d.host === url.host && d.port === url.port))
    throw new UserError(
      `connection ${name} has not verified ${url.host}:${url.port}; add the destination first`,
    )
  const credential = await withStore(
    home,
    deps.places,
    'create',
    readCredential(connection.id).pipe(
      Effect.catchTag('ConnectionUnavailable', (e) =>
        Effect.fail(new UserError(`connection ${name} cannot be used now (${e.reason})`)),
      ),
    ),
  )
  const probed = await probeMcp(deps, url, authorizeWith(connection, url, credential))
  showTools(deps, url, probed, connection.routes.mcp?.tools)
  await confirmed(deps, yes, 'Pin these tool definitions?')
  await withStore(
    home,
    deps.places,
    'create',
    Effect.gen(function* () {
      const store = yield* ConnectionStore
      yield* exclusive(() =>
        Effect.runPromise(
          setMcpRoute(name, routeOf(url, probed)).pipe(
            Effect.provideService(ConnectionStore, store),
            Effect.catchTag('NoSuchConnection', () =>
              Effect.fail(new UserError(`no connection named ${name}`)),
            ),
          ),
        ),
      )
    }),
  )
  deps.out(`added the MCP route to ${name}`)
}

const bearer = (token: string) => (headers: Headers) => {
  headers.set('authorization', `Bearer ${token}`)
  return headers
}

const checkEndpoint = (raw: string) => {
  try {
    return parseEndpoint(raw)
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e))
  }
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

const canonical = (raw: string) => {
  if (!URL.canParse(raw)) return undefined
  const u = new URL(raw)
  return `${u.origin}${u.pathname.replace(/\/$/, '')}`
}

const sameResource = (a: string, b: string) => {
  const left = canonical(a)
  return left !== undefined && left === canonical(b)
}

const wellKnown = (issuer: URL, suffix: string) =>
  `${issuer.origin}/.well-known/${suffix}${issuer.pathname === '/' ? '' : issuer.pathname}`

const ResourceMetadata = z.looseObject({
  resource: z.string(),
  authorization_servers: z.array(z.string()).min(1),
})
const ServerMetadata = z.looseObject({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
})
const Registered = z.looseObject({
  client_id: z.string().min(1),
  client_secret: z.string().min(1).optional(),
})

/** MCP のサーバーが指す認可サーバーの宛先を取り込む。確かめるのは利用者で、ここでは信頼しない入力として読む */
const discover = async (deps: CliDeps, url: McpRoute['url']) => {
  const server = mcpUrlOf(url)
  const first = await reach(deps.fetch, server, {
    method: 'POST',
    headers: new Headers({
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    }),
    redirect: 'manual',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: mcpProtocols[0],
        capabilities: {},
        clientInfo: { name: 'kurumi', version: '1' },
      },
    }),
  })
  const challenge = /resource_metadata="([^"]+)"/.exec(
    first.response.headers.get('www-authenticate') ?? '',
  )?.[1]
  const origin = `https://${url.host}${url.port === 443 ? '' : `:${url.port}`}`
  const candidates = [
    ...(challenge === undefined ? [] : [challenge]),
    `${origin}/.well-known/oauth-protected-resource${url.path === '/' ? '' : url.path}`,
    `${origin}/.well-known/oauth-protected-resource`,
  ]
  for (const candidate of candidates) {
    if (!URL.canParse(candidate) || new URL(candidate).origin !== origin) continue
    const { response, text } = await reach(deps.fetch, candidate, {
      method: 'GET',
      headers: new Headers({ accept: 'application/json' }),
      redirect: 'manual',
    })
    if (!response.ok) continue
    const resource = ResourceMetadata.safeParse(readJson(text, 'the protected resource metadata'))
    if (!resource.success) continue
    // RFC 9728。メタデータの resource は、確かめた MCP の URL でなければならない（別の資源の同意を、この URL のものとして受けない）
    if (!sameResource(resource.data.resource, server))
      throw new UserError(
        `the protected resource metadata names ${resource.data.resource.slice(0, 120)}, not ${server}`,
      )
    const issuerText = resource.data.authorization_servers[0]!
    if (!URL.canParse(issuerText) || new URL(issuerText).protocol !== 'https:')
      throw new UserError(`the authorization server ${issuerText.slice(0, 80)} is not an https URL`)
    const issuer = new URL(issuerText)
    const meta = await reach(deps.fetch, wellKnown(issuer, 'oauth-authorization-server'), {
      method: 'GET',
      headers: new Headers({ accept: 'application/json' }),
      redirect: 'manual',
    })
    if (!meta.response.ok)
      throw new UserError(`${issuer.host} has no authorization server metadata`)
    const m = ServerMetadata.safeParse(readJson(meta.text, 'the authorization server metadata'))
    if (!m.success) throw new UserError('the authorization server metadata has an unknown shape')
    if (m.data.issuer.replace(/\/$/, '') !== issuer.href.replace(/\/$/, ''))
      throw new UserError(
        'the authorization server names another issuer than the one the MCP server named',
      )
    if (!m.data.code_challenge_methods_supported?.includes('S256'))
      throw new UserError('the authorization server does not support PKCE with S256')
    return {
      issuer: issuer.origin,
      endpoints: {
        authorization: checkEndpoint(m.data.authorization_endpoint),
        token: checkEndpoint(m.data.token_endpoint),
      },
      registration:
        m.data.registration_endpoint === undefined
          ? undefined
          : checkEndpoint(m.data.registration_endpoint),
    }
  }
  throw new UserError(`${url.host} does not say which authorization server it uses`)
}

const freePort = async () => {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = probe.port
  await probe.stop()
  if (port === undefined) throw new UserError('cannot find a free port')
  return port
}

/**
 * `connection connect <name> --mcp <URL>`。--client を渡さなければ、サーバーが受けるなら Host が動的に登録する。
 * 利用者が確かめるのは認可サーバーの宛先だけで、同意の後に、見えた道具の定義を確かめた写しにする。
 */
export const connectMcp = async (
  name: string,
  rawUrl: string,
  o: {
    readonly client: string | undefined
    readonly scope: string
    readonly port: number
    readonly yes: boolean
    /** false なら、認可とトークンの要求に resource を付けない（付けると断るサーバーのため） */
    readonly resource: boolean
    readonly consent: (
      endpoints: Endpoints,
      app: OAuthApp,
      scope: string,
      port: number,
      resource?: string,
      authorizeParams?: string,
    ) => Promise<Tokens>
    readonly clientOf: (name: string) => Promise<{
      readonly app: OAuthApp
      readonly endpoints: Endpoints
      readonly client: { readonly authorizeParams: string }
    }>
  },
  { deps, home }: Ctx,
) => {
  const url = urlOf(rawUrl)
  if (await withStore(home, deps.places, 'create', findConnection({ name })))
    throw new UserError(`a connection named ${name} already exists`)
  let registered = false
  let clientName = o.client
  let app: OAuthApp
  let endpoints: Endpoints
  let port = o.port
  let authorizeParams = ''
  const run = <A, E>(effect: Effect.Effect<A, E, ConnectionStore>) =>
    withStore(home, deps.places, 'create', effect)
  try {
    if (clientName !== undefined) {
      const found = await o.clientOf(clientName)
      app = found.app
      endpoints = found.endpoints
      authorizeParams = found.client.authorizeParams
    } else {
      const found = await discover(deps, url)
      deps.out(`mcp server: ${mcpUrlOf(url)}`)
      deps.out(`authorization server: ${found.issuer}`)
      deps.out(`authorization endpoint: ${found.endpoints.authorization}`)
      deps.out(`token endpoint: ${found.endpoints.token}`)
      if (found.registration === undefined)
        throw new UserError(
          `${new URL(found.issuer).host} does not accept dynamic registration; register a client with: kurumi oauth-client add, then pass --client`,
        )
      deps.out(`registration endpoint: ${found.registration}`)
      await confirmed(
        deps,
        o.yes,
        'Register Kurumi at this authorization server and ask for consent?',
      )
      port = port === 0 ? await freePort() : port
      const redirectUri = `http://127.0.0.1:${port}/callback`
      const { response, text } = await reach(deps.fetch, found.registration, {
        method: 'POST',
        headers: new Headers({ accept: 'application/json', 'content-type': 'application/json' }),
        redirect: 'manual',
        body: JSON.stringify({
          client_name: 'Kurumi',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          ...(o.scope !== '' && { scope: o.scope }),
        }),
      })
      if (!response.ok)
        throw new UserError(`the registration was refused (status ${response.status})`)
      const client = Registered.safeParse(readJson(text, 'the registration answer'))
      if (!client.success) throw new UserError('the registration answer has no client_id')
      endpoints = found.endpoints
      app = { clientId: client.data.client_id, secret: client.data.client_secret ?? null }
      clientName = name
      await run(
        addOAuthClient({ name, clientId: app.clientId, endpoints, secret: app.secret }).pipe(
          Effect.catchTag('ClientNameTaken', () =>
            Effect.fail(new UserError(`an oauth client named ${name} already exists`)),
          ),
        ),
      )
      registered = true
    }
    const tokens = await o.consent(
      endpoints,
      app,
      o.scope,
      port,
      o.resource ? mcpUrlOf(url) : undefined,
      authorizeParams,
    )
    const authorize = bearer(tokens.accessToken)
    const probed = await probeMcp(deps, url, authorize)
    showTools(deps, url, probed, undefined)
    await run(
      addOAuthConnection(
        {
          name,
          service: url.host,
          destinations: [
            {
              host: url.host,
              port: url.port,
              attach: { kind: 'header', header: 'authorization', format: 'Bearer {value}' },
            },
          ],
          routes: { mcp: routeOf(url, probed) },
          client: clientName,
          scope: o.scope,
        },
        tokens,
      ).pipe(
        Effect.catchTag('NameTaken', () =>
          Effect.fail(new UserError(`a connection named ${name} already exists`)),
        ),
      ),
    )
    if (registered && o.port === 0)
      deps.out(
        `the registered return address is http://127.0.0.1:${port}/callback; use --port ${port} to reconnect`,
      )
    deps.out(`connected ${name}`)
  } catch (e) {
    // 作りかけの登録を残さない
    if (registered && clientName !== undefined)
      await run(removeOAuthClient(clientName).pipe(Effect.ignore)).catch(() => {})
    throw e
  }
}
