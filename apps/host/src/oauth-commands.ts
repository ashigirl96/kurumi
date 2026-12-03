import { nameRule } from '@kurumi/connections/names'
import {
  type Endpoints,
  type OAuthApp,
  type Tokens,
  Rejected,
  authorizeParamsOf,
  exchangeCode,
  parseEndpoint,
  startConsent,
} from '@kurumi/connections/oauth'
import {
  type ClientInUse,
  type NotOAuth,
  addOAuthClient,
  addOAuthConnection,
  listOAuthClients,
  readOAuthClient,
  reconnectOAuth,
  removeOAuthClient,
  replaceOAuthSecret,
  updateOAuthClient,
} from '@kurumi/connections/oauth-store'
import { findConnection } from '@kurumi/connections/store'
import { Effect } from 'effect'

import type { CliDeps, Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { parseDestinations } from './connection-commands.ts'
import { withStore } from './connection-store.ts'
import { connectMcp } from './mcp-commands.ts'
import { UserError } from './user-error.ts'

const text = { kind: 'text' } as const

export const oauthCommands = {
  'oauth-client add': {
    words: ['oauth-client', 'add'],
    args: [{ name: 'name', value: { kind: 'new' } }],
    options: [
      { name: 'client-id', value: text, required: true },
      { name: 'authorization-endpoint', value: text, required: true },
      { name: 'token-endpoint', value: text, required: true },
      { name: 'public', value: 'flag' },
      // 認可の要求に足す name=value。Google の access_type=offline など
      { name: 'authorize-param', value: text, multiple: true },
    ],
    access: 'write',
  },
  'oauth-client list': { words: ['oauth-client', 'list'], args: [], options: [], access: 'read' },
  'oauth-client update': {
    words: ['oauth-client', 'update'],
    args: [{ name: 'name', value: text }],
    options: [
      { name: 'authorization-endpoint', value: text },
      { name: 'token-endpoint', value: text },
      // 渡すと、足す値を全部これに置き換える
      { name: 'authorize-param', value: text, multiple: true },
    ],
    access: 'write',
  },
  'oauth-client replace': {
    words: ['oauth-client', 'replace'],
    args: [{ name: 'name', value: text }],
    options: [],
    access: 'write',
  },
  'oauth-client remove': {
    words: ['oauth-client', 'remove'],
    args: [{ name: 'name', value: text }],
    options: [],
    access: 'write',
  },
  'connection connect': {
    words: ['connection', 'connect'],
    args: [{ name: 'name', value: { kind: 'new' } }],
    options: [
      { name: 'client', value: text },
      { name: 'destination', value: text },
      // リモートの MCP サーバー。--client が無ければ、サーバーが受けるなら Host が動的に登録する
      { name: 'mcp', value: text },
      { name: 'scope', value: text },
      { name: 'port', value: text },
      { name: 'yes', value: 'flag' },
      // 手で登録した Client で、resource を付けると断るサーバーのとき
      { name: 'no-resource', value: 'flag' },
    ],
    access: 'write',
  },
  'connection reconnect': {
    words: ['connection', 'reconnect'],
    args: [{ name: 'name', value: { kind: 'connection' } }],
    options: [
      { name: 'port', value: text },
      { name: 'scope', value: text },
    ],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

const consentTimeoutMs = 5 * 60_000

const checkEndpoint = (raw: string | undefined) => {
  try {
    return parseEndpoint(raw ?? '')
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e))
  }
}

const parsePort = (raw: string | undefined) => {
  if (raw === undefined) return 0
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : -1
  if (port < 1 || port > 65535) throw new UserError(`invalid port ${raw}`)
  return port
}

const parseAuthorizeParams = (pairs: readonly string[]) => {
  try {
    return authorizeParamsOf(pairs)
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e))
  }
}

const parseSecret = (lines: readonly string[]) => {
  const value = (lines[0] ?? '').trim()
  if (value === '') throw new UserError('the value is empty')
  if (/\p{Cc}/u.test(value)) throw new UserError('the value has a control character')
  return value
}

const done = '<!doctype html><title>kurumi</title><p>Consent received. You can close this tab.'

/**
 * 同意。戻りは、この機械の 127.0.0.1 の戻り先で受ける（ブラウザの無い機械は SSH で同じ port を転送する）。
 * 提供元は、Credential の送り先として利用者が確かめた 2 つの endpoint だけを使う。
 */
const consent = async (
  deps: CliDeps,
  endpoints: Endpoints,
  app: OAuthApp,
  scope: string,
  port: number,
  resource?: string,
  authorizeParams = '',
): Promise<Tokens> => {
  const received = Promise.withResolvers<URL>()
  let server: Bun.Server<undefined>
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port,
      fetch: (req) => {
        const url = new URL(req.url)
        if (url.pathname !== '/callback') return new Response('not found', { status: 404 })
        received.resolve(url)
        return new Response(done, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })
  } catch (e) {
    throw new UserError(
      `cannot listen on 127.0.0.1:${port}: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  const timer = setTimeout(
    () => received.reject(new UserError('consent timed out; run the command again')),
    consentTimeoutMs,
  )
  try {
    const redirectUri = `http://127.0.0.1:${server.port}/callback`
    const started = await startConsent(
      endpoints,
      app,
      redirectUri,
      scope,
      resource,
      authorizeParams,
    )
    deps.out(`authorization server: ${new URL(endpoints.authorization).origin}`)
    deps.out(
      `token endpoint: ${new URL(endpoints.token).origin}${new URL(endpoints.token).pathname}`,
    )
    deps.out(`return address: ${redirectUri}`)
    deps.out(
      `without a browser on this machine, forward the return address over SSH: ssh -L ${server.port}:127.0.0.1:${server.port} <this machine>`,
    )
    deps.out(started.url)
    await deps.openUrl(started.url).catch(() => undefined)
    const callback = await received.promise
    let tokens: Tokens
    try {
      tokens = await exchangeCode(endpoints, app, started, redirectUri, callback, resource)
    } catch (e) {
      if (e instanceof Rejected) throw new UserError(`the provider refused: ${e.message}`)
      throw e
    }
    if (tokens.refreshToken === null && tokens.expiresAt !== null)
      deps.out(
        `the provider gave no refresh token; the connection stops working at ${tokens.expiresAt.toISOString()} and then needs: kurumi connection reconnect <name> (some providers give one only with --authorize-param on the oauth client)`,
      )
    return tokens
  } finally {
    clearTimeout(timer)
    await server.stop()
  }
}

const noSuchClient = (name: string) => new UserError(`no oauth client named ${name}`)

const clientOf = (name: string, deps: CliDeps, home: Parameters<typeof withStore>[0]) =>
  withStore(
    home,
    deps.places,
    'create',
    readOAuthClient(name).pipe(
      Effect.catchTag('NoSuchClient', () => Effect.fail(noSuchClient(name))),
    ),
  )

export const oauthHandlers = {
  'oauth-client add': async ({ args: [name = ''], options, lists, ctx: { deps, home } }) => {
    if (!nameRule.test(name)) throw new UserError(`invalid name ${name}`)
    const clientId = (options['client-id'] ?? '').trim()
    if (clientId === '') throw new UserError('the client id is empty')
    const endpoints = {
      authorization: checkEndpoint(options['authorization-endpoint']),
      token: checkEndpoint(options['token-endpoint']),
    }
    const authorizeParams = parseAuthorizeParams(lists['authorize-param'] ?? [])
    const secret = options.public ? null : parseSecret(await deps.readValues(['Client secret']))
    await withStore(
      home,
      deps.places,
      'create',
      addOAuthClient({ name, clientId, endpoints, secret, authorizeParams }).pipe(
        Effect.catchTag('ClientNameTaken', () =>
          Effect.fail(new UserError(`an oauth client named ${name} already exists`)),
        ),
      ),
    )
    deps.out(`added ${name}`)
  },
  'oauth-client list': async ({ ctx: { deps, home } }) => {
    for (const c of await withStore(home, deps.places, 'open', listOAuthClients))
      deps.out(
        [
          c.name,
          c.clientId,
          c.isPublic ? 'public' : 'secret',
          c.authorizationEndpoint,
          c.tokenEndpoint,
          c.authorizeParams,
        ].join('\t'),
      )
  },
  'oauth-client update': async ({ args: [name = ''], options, lists, ctx: { deps, home } }) => {
    const authorization = options['authorization-endpoint']
    const token = options['token-endpoint']
    const params = lists['authorize-param']
    if (authorization === undefined && token === undefined && params === undefined)
      throw new UserError('give --authorization-endpoint, --token-endpoint or --authorize-param')
    await withStore(
      home,
      deps.places,
      'create',
      updateOAuthClient(name, {
        ...(authorization !== undefined && { authorization: checkEndpoint(authorization) }),
        ...(token !== undefined && { token: checkEndpoint(token) }),
        ...(params !== undefined && { authorizeParams: parseAuthorizeParams(params) }),
      }).pipe(Effect.catchTag('NoSuchClient', () => Effect.fail(noSuchClient(name)))),
    )
    deps.out(
      authorization === undefined && token === undefined
        ? `updated ${name}; the next consent adds the new parameters`
        : `updated ${name}; connections that use it do not send until you run: kurumi connection reconnect <name>`,
    )
  },
  'oauth-client replace': async ({ args: [name = ''], ctx: { deps, home } }) => {
    const secret = parseSecret(await deps.readValues(['Client secret']))
    await withStore(
      home,
      deps.places,
      'create',
      replaceOAuthSecret(name, secret).pipe(
        Effect.catchTag('NoSuchClient', () => Effect.fail(noSuchClient(name))),
      ),
    )
    deps.out(`replaced ${name}`)
  },
  'oauth-client remove': async ({ args: [name = ''], ctx: { deps, home } }) => {
    await withStore(
      home,
      deps.places,
      'create',
      removeOAuthClient(name).pipe(
        Effect.catchTag('NoSuchClient', () => Effect.fail(noSuchClient(name))),
        Effect.catchTag('ClientInUse', (e: ClientInUse) =>
          Effect.fail(new UserError(`oauth client ${name} is used by ${e.by.join(', ')}`)),
        ),
      ),
    )
    deps.out(`removed ${name}`)
  },
  'connection connect': async ({ args: [name = ''], options, ctx }) => {
    const { deps, home } = ctx
    if (!nameRule.test(name)) throw new UserError(`invalid name ${name}`)
    if (options.mcp !== undefined) {
      if (options.destination !== undefined)
        throw new UserError('--destination is not used with --mcp; the destination is the URL')
      return connectMcp(
        name,
        options.mcp,
        {
          client: options.client,
          scope: (options.scope ?? '').trim(),
          port: parsePort(options.port),
          yes: options.yes === 'true',
          resource: options['no-resource'] !== 'true',
          consent: (endpoints, app, scope, port, resource, authorizeParams) =>
            consent(deps, endpoints, app, scope, port, resource, authorizeParams),
          clientOf: (client) => clientOf(client, deps, home),
        },
        ctx,
      )
    }
    if (options.client === undefined || options.destination === undefined)
      throw new UserError('--client and --destination are required (or give --mcp)')
    if (options.yes === 'true' || options['no-resource'] === 'true')
      throw new UserError('--yes and --no-resource go with --mcp')
    const hosts = parseDestinations(options.destination ?? '')
    const port = parsePort(options.port)
    const scope = (options.scope ?? '').trim()
    const { app, endpoints, client } = await clientOf(options.client ?? '', deps, home)
    if (await withStore(home, deps.places, 'create', findConnection({ name })))
      throw new UserError(`a connection named ${name} already exists`)
    const tokens = await consent(
      deps,
      endpoints,
      app,
      scope,
      port,
      undefined,
      client.authorizeParams,
    )
    await withStore(
      home,
      deps.places,
      'create',
      addOAuthConnection(
        {
          name,
          service: hosts[0]?.host ?? name,
          destinations: hosts.map((h) => ({
            ...h,
            attach: { kind: 'header', header: 'authorization', format: 'Bearer {value}' },
          })),
          routes: { cli: { destinations: hosts } },
          client: options.client ?? '',
          scope,
        },
        tokens,
      ).pipe(
        Effect.catchTag('NameTaken', () =>
          Effect.fail(new UserError(`a connection named ${name} already exists`)),
        ),
        Effect.catchTag('NoSuchClient', () => Effect.fail(noSuchClient(options.client ?? ''))),
      ),
    )
    deps.out(`connected ${name}`)
  },
  'connection reconnect': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    const port = parsePort(options.port)
    const connection = await withStore(home, deps.places, 'create', findConnection({ name }))
    if (!connection) throw new UserError(`no connection named ${name}`)
    if (!connection.oauth) throw new UserError(`connection ${name} is not an oauth connection`)
    const { app, endpoints, client } = await clientOf(connection.oauth.client, deps, home)
    // --scope は今の scope に足す。同意をやり直さないと提供元が新しい scope を出さない
    const scope = [...new Set(`${connection.oauth.scope} ${options.scope ?? ''}`.split(/\s+/))]
      .filter((s) => s !== '')
      .join(' ')
    const tokens = await consent(
      deps,
      endpoints,
      app,
      scope,
      port,
      undefined,
      client.authorizeParams,
    )
    await withStore(
      home,
      deps.places,
      'create',
      reconnectOAuth(name, tokens, scope).pipe(
        Effect.catchTag('NoSuchConnection', () =>
          Effect.fail(new UserError(`no connection named ${name}`)),
        ),
        Effect.catchTag('NotOAuth', (e: NotOAuth) =>
          Effect.fail(new UserError(`connection ${e.name} is not an oauth connection`)),
        ),
      ),
    )
    deps.out(`reconnected ${name}`)
  },
} satisfies Record<string, Handler>
