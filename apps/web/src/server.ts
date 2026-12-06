import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { hostTokenPath, kurumiHome } from '@kurumi/host-api'

import index from './index.html'

const port = Number(process.env['KURUMI_WEB_PORT'] ?? 5173)
const hostUrl = process.env['KURUMI_HOST_URL'] ?? 'http://127.0.0.1:7420'
const home = kurumiHome(process.env, homedir())
const ownHosts = [`localhost:${port}`, `127.0.0.1:${port}`]
const cookieName = 'kurumi_web'

// 再起動や --hot で変わらないよう Kurumi Home に置き、開いたままのタブの入場を保つ
const webToken = (() => {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, 'web-token')
  try {
    writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
  } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e
  }
  return readFileSync(path, 'utf8').trim()
})()

const same = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

const cookieOf = (req: Request) =>
  new RegExp(`(?:^|;\\s*)${cookieName}=([^;]+)`).exec(req.headers.get('cookie') ?? '')?.[1] ?? ''

/** 端末に出した URL を開いたブラウザにだけ、入場のクッキーを渡す */
const signIn = (req: Request) => {
  const url = new URL(req.url)
  if (!same(url.searchParams.get('token') ?? '', webToken))
    return new Response('open the URL that the Web server printed', { status: 403 })
  return new Response(null, {
    status: 303,
    headers: {
      location: '/',
      'set-cookie': `${cookieName}=${webToken}; HttpOnly; SameSite=Strict; Path=/`,
    },
  })
}

/**
 * Host API への中継。Host のトークンはここで付け、ブラウザには渡さない。
 * コンテナからも 127.0.0.1 に届き、ヘッダーは偽れるので、入場のクッキーが無い要求は中継しない。
 */
const toHost = async (req: Request) => {
  // DNS rebinding で、ほかのサイトのページに Run の返事を読ませない
  if (!ownHosts.includes(req.headers.get('host') ?? '')) return new Response(null, { status: 403 })
  if (!same(cookieOf(req), webToken)) return new Response(null, { status: 401 })
  let token: string
  try {
    token = readFileSync(hostTokenPath(home), 'utf8').trim()
  } catch {
    return Response.json({ message: `no Host token at ${hostTokenPath(home)}` }, { status: 503 })
  }
  const url = new URL(req.url)
  const headers = new Headers(req.headers)
  headers.delete('host')
  headers.delete('cookie')
  headers.set('authorization', `Bearer ${token}`)
  return fetch(new URL(`${url.pathname}${url.search}`, hostUrl), {
    method: req.method,
    headers,
    body: req.body,
    redirect: 'manual',
  })
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  routes: { '/api/*': toHost, '/sign-in': signIn, '/*': index },
  development: process.env['NODE_ENV'] !== 'production' && { hmr: true, console: true },
})

console.log(
  `Kurumi Web: ${new URL(`/sign-in?token=${webToken}`, server.url).href.replace('127.0.0.1', 'localhost')}`,
)
