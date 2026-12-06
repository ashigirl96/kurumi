import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'

import { hostTokenPath, kurumiHome } from '@kurumi/host-api'

import index from './index.html'

const port = Number(process.env['KURUMI_WEB_PORT'] ?? 5173)
const hostUrl = process.env['KURUMI_HOST_URL'] ?? 'http://127.0.0.1:7420'
const tokenPath = hostTokenPath(kurumiHome(process.env, homedir()))
const ownHosts = [`localhost:${port}`, `127.0.0.1:${port}`]

/** Host API への中継。トークンはここで付け、ブラウザには渡さない */
const toHost = async (req: Request) => {
  // DNS rebinding で、ほかのサイトのページに Run の返事を読ませない
  if (!ownHosts.includes(req.headers.get('host') ?? '')) return new Response(null, { status: 403 })
  let token: string
  try {
    token = readFileSync(tokenPath, 'utf8').trim()
  } catch {
    return Response.json({ message: `no Host token at ${tokenPath}` }, { status: 503 })
  }
  const url = new URL(req.url)
  const headers = new Headers(req.headers)
  headers.delete('host')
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
  routes: { '/api/*': toHost, '/*': index },
  development: process.env['NODE_ENV'] !== 'production' && { hmr: true, console: true },
})

console.log(`Kurumi Web: ${server.url}`)
