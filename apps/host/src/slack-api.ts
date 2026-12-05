import type { VerifyFetch } from '@kurumi/connections/verify'
import { defaultApiBase } from '@kurumi/slack-channel/deliver'
import { z } from 'zod'

export class SlackApiError extends Error {
  readonly method: string
  readonly code: string
  constructor(method: string, code: string) {
    super(`slack ${method}: ${code}`)
    this.method = method
    this.code = code
  }
}

const Reply = z.looseObject({ ok: z.boolean(), error: z.string().optional() })

const request = async (
  doFetch: VerifyFetch,
  method: string,
  token: string | undefined,
  body: string | FormData,
  contentType?: string,
) => {
  const headers = new Headers({ accept: 'application/json', 'user-agent': 'kurumi' })
  if (token !== undefined) headers.set('authorization', `Bearer ${token}`)
  if (contentType !== undefined) headers.set('content-type', contentType)
  const response = await doFetch(`${defaultApiBase}/${method}`, {
    method: 'POST',
    headers,
    redirect: 'manual',
    body,
  })
  // 流量制限や 5xx は JSON でない応答で返ることがあり、流し直しで進める失敗として呼び出し側に渡す。
  const parsed = Reply.safeParse(await response.json().catch(() => undefined))
  if (!parsed.success) throw new SlackApiError(method, String(response.status))
  const reply = parsed.data
  if (!reply.ok) throw new SlackApiError(method, reply.error ?? String(response.status))
  return { reply, headers: response.headers }
}

const call = (...args: Parameters<typeof request>) => request(...args).then((r) => r.reply)

const form = (
  doFetch: VerifyFetch,
  method: string,
  token: string | undefined,
  p: Record<string, string>,
) =>
  call(
    doFetch,
    method,
    token,
    new URLSearchParams(p).toString(),
    'application/x-www-form-urlencoded',
  )

const field = (reply: object, name: string) => {
  const value: unknown = Reflect.get(reply, name)
  if (typeof value !== 'string' || value === '') throw new Error(`Slack did not answer ${name}`)
  return value
}

/** 設定トークンが生きていて、どの workspace のものかを知る */
export const configTeam = async (doFetch: VerifyFetch, accessToken: string) =>
  field(await form(doFetch, 'auth.test', accessToken, {}), 'team_id')

/** 返った値で、古い refresh token は使えなくなる */
export const rotateConfig = async (doFetch: VerifyFetch, refreshToken: string) => {
  const reply = await form(doFetch, 'tooling.tokens.rotate', undefined, {
    refresh_token: refreshToken,
  })
  const exp: unknown = Reflect.get(reply, 'exp')
  return {
    accessToken: field(reply, 'token'),
    refreshToken: field(reply, 'refresh_token'),
    teamId: field(reply, 'team_id'),
    expiresAt: typeof exp === 'number' ? new Date(exp * 1000) : null,
  }
}

export const createApp = async (doFetch: VerifyFetch, token: string, manifest: object) =>
  field(
    await form(doFetch, 'apps.manifest.create', token, { manifest: JSON.stringify(manifest) }),
    'app_id',
  )

/** 文書に無い API。Slack CLI が使う。呼ぶたびに app-level のトークンが 1 つ増え、bot のトークンは変わらない。`user` のトークンは捨てる */
export const installApp = async (
  doFetch: VerifyFetch,
  token: string,
  appId: string,
  botScopes: readonly string[],
) => {
  const reply = await call(
    doFetch,
    'apps.developerInstall',
    token,
    JSON.stringify({ app_id: appId, bot_scopes: botScopes }),
    'application/json; charset=utf-8',
  )
  const tokens: unknown = Reflect.get(reply, 'api_access_tokens')
  if (typeof tokens !== 'object' || tokens === null)
    throw new Error('Slack did not answer api_access_tokens')
  return { botToken: field(tokens, 'bot'), appToken: field(tokens, 'app_level') }
}

/** app の今の manifest。当て直すときは、これに足して返す */
export const exportManifest = async (doFetch: VerifyFetch, token: string, appId: string) =>
  z
    .record(z.string(), z.unknown())
    .parse(
      Reflect.get(
        await form(doFetch, 'apps.manifest.export', token, { app_id: appId }),
        'manifest',
      ),
    )

/** manifest は全部を置き換える。scope を足しても、入れ直すまで bot のトークンには付かない */
export const updateManifest = async (
  doFetch: VerifyFetch,
  token: string,
  appId: string,
  manifest: object,
) => {
  await form(doFetch, 'apps.manifest.update', token, {
    app_id: appId,
    manifest: JSON.stringify(manifest),
  })
}

/** トークンが今持つ scope。Slack は応答の `x-oauth-scopes` ヘッダーで返す */
export const tokenScopes = async (doFetch: VerifyFetch, token: string) => {
  const { headers } = await request(
    doFetch,
    'auth.test',
    token,
    '',
    'application/x-www-form-urlencoded',
  )
  const scopes = headers.get('x-oauth-scopes')
  // 無いのを「scope が無い」と読むと、入れ直すたびに app-level のトークンが増え続ける。
  if (scopes === null) throw new SlackApiError('auth.test', 'no x-oauth-scopes header')
  return scopes.split(',')
}

/**
 * `refused` は `no_permission`。消した後の app にも、見えない workspace の app にも、Slack はこれを返す（前者は確かめた）。
 * 流し直しで残りを進めるため、呼び出し側が、app が本当に消えたかを別に確かめて決める
 */
export const deleteApp = (doFetch: VerifyFetch, token: string, appId: string) =>
  form(doFetch, 'apps.manifest.delete', token, { app_id: appId }).then(
    () => 'deleted' as const,
    (e: unknown) => {
      if (e instanceof SlackApiError && e.code === 'app_not_found') return 'gone' as const
      if (e instanceof SlackApiError && e.code === 'no_permission') return 'refused' as const
      throw e
    },
  )

// 消した app の bot のトークンに、本物の Slack は `account_inactive` を返す（確かめた）。
const deadToken = new Set(['invalid_auth', 'account_inactive', 'token_revoked', 'not_authed'])

/** トークンがまだ通るか。通らない理由が失効でなければ（流量制限など）、投げる */
export const tokenWorks = (doFetch: VerifyFetch, token: string) =>
  form(doFetch, 'auth.test', token, {}).then(
    () => true,
    (e: unknown) => {
      if (e instanceof SlackApiError && deadToken.has(e.code)) return false
      throw e
    },
  )

/** 文書に無い API。512×512 以上の画像 */
export const setIcon = async (doFetch: VerifyFetch, token: string, appId: string, png: Buffer) => {
  const body = new FormData()
  body.append('app_id', appId)
  body.append('file', new Blob([png], { type: 'image/png' }), 'icon.png')
  await call(doFetch, 'apps.icon.set', token, body)
}
