import * as oauth from 'oauth4webapi'

export type Endpoints = { readonly authorization: string; readonly token: string }
export type OAuthApp = { readonly clientId: string; readonly secret: string | null }
export type Tokens = {
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAt: Date | null
}

/** 提供元が更新や交換を拒んだ。再接続が要る */
export class Rejected extends Error {}

/** 提供元の返事を待つ時間。更新の貸し出しより短くして、生きている更新が貸し出しの切れた後に終わらないようにする */
export const requestTimeoutMs = 20_000

const loopback = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** https だけ。利用者の機械の中の提供元（試験と開発）に限って http を許す */
export const parseEndpoint = (raw: string): string => {
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (!url || url.username || url.password || url.hash)
    throw new Error(`invalid endpoint ${raw}; give an https URL`)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname)))
    throw new Error(`invalid endpoint ${raw}; give an https URL`)
  return url.href
}

const server = (endpoints: Endpoints): oauth.AuthorizationServer => ({
  issuer: new URL(endpoints.authorization).origin,
  authorization_endpoint: endpoints.authorization,
  token_endpoint: endpoints.token,
})

const insecure = (endpoints: Endpoints) =>
  new URL(endpoints.token).protocol === 'http:' ? { [oauth.allowInsecureRequests]: true } : {}

const auth = (app: OAuthApp) =>
  app.secret === null ? oauth.None() : oauth.ClientSecretPost(app.secret)

const requestOptions = (endpoints: Endpoints) => ({
  ...insecure(endpoints),
  signal: AbortSignal.timeout(requestTimeoutMs),
})

const tokensOf = (response: oauth.TokenEndpointResponse): Tokens => ({
  accessToken: response.access_token,
  refreshToken: response.refresh_token ?? null,
  expiresAt:
    typeof response.expires_in === 'number'
      ? new Date(Date.now() + response.expires_in * 1000)
      : null,
})

const transient = new Set(['temporarily_unavailable', 'server_error'])

/** 提供元の OAuth のエラーは拒否。通信の失敗と 5xx は、拒否と決めずにそのまま投げる */
const classify = (e: unknown): never => {
  if (e instanceof oauth.ResponseBodyError && !transient.has(e.error)) throw new Rejected(e.error)
  if (e instanceof oauth.WWWAuthenticateChallengeError) throw new Rejected('invalid_client')
  throw e
}

export type Consent = { readonly url: string; readonly verifier: string; readonly state: string }

/** 認可の URL。PKCE はいつも付ける（公開クライアントはこれだけが守り） */
export const startConsent = async (
  endpoints: Endpoints,
  app: OAuthApp,
  redirectUri: string,
  scope: string,
  resource?: string,
): Promise<Consent> => {
  const verifier = oauth.generateRandomCodeVerifier()
  const state = oauth.generateRandomState()
  const url = new URL(endpoints.authorization)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', app.clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', await oauth.calculatePKCECodeChallenge(verifier))
  url.searchParams.set('code_challenge_method', 'S256')
  if (scope !== '') url.searchParams.set('scope', scope)
  // RFC 8707。MCP のサーバーの URL。トークンの宛先をこのサーバーに絞る
  if (resource !== undefined) url.searchParams.set('resource', resource)
  return { url: url.href, verifier, state }
}

/** 戻り先に届いた URL から、code を交換する。access_denied などは Rejected */
export const exchangeCode = async (
  endpoints: Endpoints,
  app: OAuthApp,
  consent: Consent,
  redirectUri: string,
  callback: URL,
  resource?: string,
): Promise<Tokens> => {
  const as = server(endpoints)
  const client: oauth.Client = { client_id: app.clientId }
  // 提供元は 1 つに確かめてあるので、iss は比べない。
  const params = new URL(callback)
  params.searchParams.delete('iss')
  try {
    const checked = oauth.validateAuthResponse(as, client, params, consent.state)
    const response = await oauth.authorizationCodeGrantRequest(
      as,
      client,
      auth(app),
      checked,
      redirectUri,
      consent.verifier,
      {
        ...requestOptions(endpoints),
        ...(resource !== undefined && { additionalParameters: { resource } }),
      },
    )
    return tokensOf(await oauth.processAuthorizationCodeResponse(as, client, response))
  } catch (e) {
    if (e instanceof oauth.AuthorizationResponseError) throw new Rejected(e.error)
    return classify(e)
  }
}

export const refresh = async (
  endpoints: Endpoints,
  app: OAuthApp,
  refreshToken: string,
): Promise<Tokens> => {
  const as = server(endpoints)
  const client: oauth.Client = { client_id: app.clientId }
  try {
    const response = await oauth.refreshTokenGrantRequest(
      as,
      client,
      auth(app),
      refreshToken,
      requestOptions(endpoints),
    )
    return tokensOf(await oauth.processRefreshTokenResponse(as, client, response))
  } catch (e) {
    return classify(e)
  }
}
