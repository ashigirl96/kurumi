import { createHash } from 'node:crypto'

export type TokenCall = {
  readonly path: string
  readonly grant: string
  readonly form: URLSearchParams
}

const failure = (error: string) => Response.json({ error }, { status: 400 })

/**
 * 偽の認可サーバーとトークンの発行先。PKCE を確かめ、トークンの要求に付いた値をそのまま覚える。
 * `/token` と `/token2` は同じ発行先で、利用者が確かめた endpoint が変わった場合を作るために 2 つある。
 */
export const fakeOAuth = (options: { delayMs?: number; rotate?: boolean } = {}) => {
  const authorizations: URLSearchParams[] = []
  const calls: TokenCall[] = []
  const registrations: Record<string, unknown>[] = []
  const codes = new Map<string, { challenge: string; scope: string; offline: boolean }>()
  const valid = new Set<string>()
  let issued = 0
  const state = {
    delayMs: options.delayMs ?? 0,
    rotate: options.rotate ?? true,
    expiresIn: 3600,
    issuer: 'https://auth.example.test',
    registration: true,
    /** Google のように、認可の要求に access_type=offline が無ければ更新用の値を出さない */
    offlineOnly: false,
  }

  const issue = (scope: string, reuse?: string, withRefresh = true) => {
    issued += 1
    const refresh = reuse ?? `rt-${issued}`
    if (withRefresh) valid.add(refresh)
    return Response.json({
      access_token: `at-${issued}`,
      ...(withRefresh && { refresh_token: refresh }),
      expires_in: state.expiresIn,
      token_type: 'Bearer',
      scope,
    })
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/authorize') {
        authorizations.push(url.searchParams)
        const code = `code-${codes.size + authorizations.length}`
        codes.set(code, {
          challenge: url.searchParams.get('code_challenge') ?? '',
          scope: url.searchParams.get('scope') ?? '',
          offline: url.searchParams.get('access_type') === 'offline',
        })
        const back = new URL(url.searchParams.get('redirect_uri') ?? '')
        back.searchParams.set('code', code)
        back.searchParams.set('state', url.searchParams.get('state') ?? '')
        return Response.redirect(back.href, 302)
      }
      // 動的な登録を受ける認可サーバーのメタデータ（RFC 8414）と登録口（RFC 7591）。issuer は `issuer` で名乗る
      if (url.pathname === '/.well-known/oauth-authorization-server')
        return Response.json({
          issuer: state.issuer,
          authorization_endpoint: `${url.origin}/authorize`,
          token_endpoint: `${url.origin}/token`,
          ...(state.registration && { registration_endpoint: `${url.origin}/register` }),
          code_challenge_methods_supported: ['S256'],
        })
      if (url.pathname === '/register') {
        const body: unknown = await req.json()
        registrations.push(
          typeof body === 'object' && body !== null ? Object.fromEntries(Object.entries(body)) : {},
        )
        return Response.json({ client_id: `dynamic-${registrations.length}` }, { status: 201 })
      }
      if (url.pathname === '/token' || url.pathname === '/token2') {
        const form = new URLSearchParams(await req.text())
        const grant = form.get('grant_type') ?? ''
        calls.push({ path: url.pathname, grant, form })
        if (state.delayMs > 0) await Bun.sleep(state.delayMs)
        if (grant === 'authorization_code') {
          const code = codes.get(form.get('code') ?? '')
          const verifier = form.get('code_verifier') ?? ''
          const challenge = createHash('sha256').update(verifier).digest('base64url')
          if (!code || code.challenge !== challenge) return failure('invalid_grant')
          codes.delete(form.get('code') ?? '')
          return issue(code.scope, undefined, !state.offlineOnly || code.offline)
        }
        const old = form.get('refresh_token') ?? ''
        if (!valid.has(old)) return failure('invalid_grant')
        if (!state.rotate) return issue('', old)
        valid.delete(old)
        return issue('')
      }
      return new Response('not found', { status: 404 })
    },
  })

  return {
    origin: `http://127.0.0.1:${server.port}`,
    authorizations,
    registrations,
    calls,
    state,
    refreshCalls: () => calls.filter((c) => c.grant === 'refresh_token'),
    /** 提供元が、更新用の値を黙って無効にした（失効、または入れ替わった） */
    invalidate: (refreshToken: string) => valid.delete(refreshToken),
    revokeAll: () => valid.clear(),
    stop: () => void server.stop(true),
  }
}
