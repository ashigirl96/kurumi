import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { hostTokenPath, kurumiHome, webTokenHeader } from '@kurumi/host-api'

import index from './index.html'

const port = Number(process.env['KURUMI_WEB_PORT'] ?? 5173)
const hostUrl = process.env['KURUMI_HOST_URL'] ?? 'http://127.0.0.1:7420'
const home = kurumiHome(process.env, homedir())
const ownHosts = [`localhost:${port}`, `127.0.0.1:${port}`]

// 再起動や --hot で変わらないよう Kurumi Home に置く。替えるときはファイルを消して起こし直す
const webToken = (() => {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, 'web-token')
  try {
    writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
  } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e
  }
  const token = readFileSync(path, 'utf8').trim()
  // 書き込みの途中で落ちた空のファイルを通すと、トークンの無い要求が中継される
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error(`${path} is broken: delete it and restart`)
  return token
})()

const same = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/**
 * Host API への中継。Host のトークンはここで付け、ブラウザには渡さない。
 * コンテナからも 127.0.0.1 に届き、ヘッダーは偽れるので、入場のトークンが無い要求は中継しない。
 * クッキーはポートを区別せず localhost のほかのポートにも送られるので、ページが出自ごとの localStorage から付ける。
 */
const toHost = async (req: Request) => {
  // DNS rebinding で、ほかのサイトのページに Run の返事を読ませない
  if (!ownHosts.includes(req.headers.get('host') ?? '')) return new Response(null, { status: 403 })
  if (!same(req.headers.get(webTokenHeader) ?? '', webToken))
    return new Response(null, { status: 401 })
  let token: string
  try {
    token = readFileSync(hostTokenPath(home), 'utf8').trim()
  } catch {
    return Response.json({ message: `no Host token at ${hostTokenPath(home)}` }, { status: 503 })
  }
  const url = new URL(req.url)
  const headers = new Headers(req.headers)
  headers.delete('host')
  headers.delete(webTokenHeader)
  headers.set('authorization', `Bearer ${token}`)
  return fetch(new URL(`${url.pathname}${url.search}`, hostUrl), {
    method: req.method,
    headers,
    body: req.body,
    redirect: 'manual',
  }).catch(() => Response.json({ message: `cannot reach the Host at ${hostUrl}` }, { status: 503 }))
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  routes: { '/api/*': toHost, '/*': index },
  development: process.env['NODE_ENV'] !== 'production' && { hmr: true, console: true },
})

const signIn = `http://localhost:${server.port}/#token=${webToken}`
// launchd から起こすと標準出力はログのファイルになるので、入場の URL は端末にだけ出し、Finder から開ける 0600 のファイルに置く
writeFileSync(
  join(home, 'web.webloc'),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>URL</key><string>${signIn}</string></dict></plist>
`,
  { mode: 0o600 },
)
console.log(
  process.stdout.isTTY
    ? `Kurumi Web: ${signIn}`
    : `Kurumi Web: http://localhost:${server.port} (sign in by opening ${join(home, 'web.webloc')})`,
)
