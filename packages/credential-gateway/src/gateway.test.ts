import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { lookup as dnsLookup } from 'node:dns/promises'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import {
  connect as netConnect,
  createServer as createNetServer,
  type Server as NetServer,
} from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'

import type { Credential, HostPortKey } from '@kurumi/connections/model'

import { type CaFiles, ensureCa } from './ca.ts'
import { type CredentialGateway, type GatewayEvent, startCredentialGateway } from './gateway.ts'

const portOf = (server: NetServer) => {
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('not listening')
  return address.port
}

// curl の --unix-socket はプロキシへの接続に使えないので、空きポートで受けてソケットへ流す
const forwardTo = async (socketPath: string) => {
  const server = createNetServer((client) => {
    const up = netConnect(socketPath)
    const close = () => (client.destroy(), up.destroy())
    for (const s of [client, up]) s.on('error', close).on('close', close)
    client.pipe(up).pipe(client)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: portOf(server) }
}

const token = 'turn-token'
const secret = 'real-secret-value'
let dir: string
let ca: CaFiles
let echo: Server
let echoUrl: string
let gateway: CredentialGateway
let forwarder: NetServer
let proxyPort: number
const events: GatewayEvent[] = []
const answers: Record<string, { address: string; family: number }[]> = {
  'mixed.test': [
    { address: '8.8.8.8', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ],
}
const lookups: string[] = []
const streamClosed = Promise.withResolvers<void>()

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kurumi-gateway-'))
  ca = await ensureCa(join(dir, 'ca'), join(dir, 'tmp'))
  echo = createServer((req, res) => {
    if (req.url === '/truncate') {
      res.writeHead(200, { 'content-length': '1000' }).write('partial')
      setTimeout(() => req.socket.destroy(), 50)
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1:1/followed' }).end()
      return
    }
    if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const tick = setInterval(() => res.write('data: x\n\n'), 50)
      res.once('close', () => (clearInterval(tick), streamClosed.resolve()))
      return
    }
    let body = ''
    req.on('data', (c: Buffer) => (body += c))
    req.on('end', () =>
      res
        .writeHead(201, { 'content-type': 'application/json', 'x-upstream': 'yes' })
        .end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body })),
    )
  })
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r))
  echoUrl = `http://127.0.0.1:${portOf(echo)}`
  const credentials = new Map<HostPortKey, Credential>([
    [
      'api.example.test:443',
      {
        connection: 'example',
        attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
        secret,
      },
    ],
    [
      'denied.test:443',
      {
        connection: 'denied',
        attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
        secret,
      },
    ],
    [
      'git.example.test:443',
      { connection: 'git', attach: { kind: 'basic', username: 'x-access-token' }, secret },
    ],
    [
      'fresh.example.test:443',
      {
        connection: 'fresh',
        attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
        secret,
      },
    ],
  ])
  const socketPath = join(dir, 'gateway.sock')
  gateway = await startCredentialGateway({
    ca,
    tmpDir: join(dir, 'tmp'),
    proxyToken: token,
    socketPath,
    credentials,
    log: (e) => events.push(e),
    deniedHosts: new Set(['denied.test']),
    refusedInternalApi: 'kurumi.internal',
    lookup: async (host) => {
      lookups.push(host)
      if (!host.endsWith('.test')) return dnsLookup(host, { all: true })
      const found = answers[host]
      if (!found) throw new Error('ENOTFOUND')
      return found
    },
    upstreams: {
      'api.example.test:443': echoUrl,
      'git.example.test:443': echoUrl,
      'fresh.example.test:443': echoUrl,
      'public.test:8080': echoUrl,
      'public.test:80': echoUrl,
      'denied.test:80': echoUrl,
    },
  })
  const forwarded = await forwardTo(socketPath)
  forwarder = forwarded.server
  proxyPort = forwarded.port
})

afterAll(() => {
  gateway.stop()
  forwarder.close()
  echo.close()
  rmSync(dir, { recursive: true, force: true })
})

const curl = async (url: string, { auth = `kurumi:${token}`, args = [] as string[] } = {}) => {
  const proc = Bun.spawn(
    [
      'curl',
      '-s',
      '--proxy',
      `http://${auth}@127.0.0.1:${proxyPort}`,
      '--cacert',
      ca.bundlePath,
      '-w',
      '\n%{http_connect} %{http_code}',
      ...args,
      url,
    ],
    { stdout: 'pipe', stderr: 'ignore' },
  )
  const out = await new Response(proc.stdout).text()
  const exit = await proc.exited
  const lines = out.split('\n')
  const [connect, code] = lines.pop()!.split(' ').map(Number)
  return { connect, code, exit, body: lines.join('\n') }
}

test('トークンが無い・違う要求は 407 で断る', async () => {
  expect((await curl('https://api.example.test/', { auth: 'kurumi:wrong' })).connect).toBe(407)
  expect((await curl('http://plain.example.test/', { auth: 'kurumi:wrong' })).code).toBe(407)
})

test('Connection の宛先には、クライアントの認証を本物の秘密に置き換え、path とクエリと本文はそのまま送る', async () => {
  const r = await curl('https://api.example.test/v1/messages?beta=true', {
    args: ['-H', 'authorization: Bearer kurumi-dummy-oauth-token', '-d', 'hello'],
  })
  expect(r.code).toBe(201)
  const seen = JSON.parse(r.body)
  expect(seen.method).toBe('POST')
  expect(seen.url).toBe('/v1/messages?beta=true')
  expect(seen.body).toBe('hello')
  expect(seen.headers.authorization).toBe(`Bearer ${secret}`)
  expect(seen.headers.host).toBe('api.example.test')
  expect(seen.headers['proxy-authorization']).toBeUndefined()
})

test('Basic の付け方は、利用者名と秘密を authorization に入れる', async () => {
  const r = await curl('https://git.example.test/repo.git/info/refs', {
    args: ['-u', 'someone:dummy'],
  })
  expect(JSON.parse(r.body).headers.authorization).toBe(
    `Basic ${Buffer.from(`x-access-token:${secret}`).toString('base64')}`,
  )
})

const lastEvent = () => events.at(-1)

test('Connection に無い公開の宛先へは、tunnel で任意の method と port の要求が届き、秘密も proxy-authorization も届かない', async () => {
  const r = await curl('http://public.test:8080/x', { args: ['-p', '-X', 'PUT', '-d', 'hi'] })
  expect(r.connect).toBe(200)
  const seen = JSON.parse(r.body)
  expect(seen.method).toBe('PUT')
  expect(seen.body).toBe('hi')
  expect(seen.headers.authorization).toBeUndefined()
  expect(seen.headers['proxy-authorization']).toBeUndefined()
  expect(events).toContainEqual({ kind: 'tunneled', host: 'public.test', port: 8080 })
})

test('Connection に無い公開の宛先への平文の HTTP は、プロキシのトークンを送らずに届き、connection 無しで記録する', async () => {
  const r = await curl('http://public.test/p?q=1', {
    args: ['-H', 'connection: x-hop', '-H', 'x-hop: 1'],
  })
  expect(r.code).toBe(201)
  const seen = JSON.parse(r.body)
  expect(seen.url).toBe('/p?q=1')
  expect(seen.headers['proxy-authorization']).toBeUndefined()
  expect(seen.headers['x-hop']).toBeUndefined()
  const sent = events.findLast((e) => e.kind === 'sent' && e.host === 'public.test')
  expect(sent).toEqual({
    kind: 'sent',
    host: 'public.test',
    port: 80,
    method: 'GET',
    path: '/p',
    status: 201,
  })
})

const ownNonLoopbackAddresses = Object.values(networkInterfaces())
  .flatMap((a) => a ?? [])
  .filter((a) => !a.internal && !a.address.startsWith('fe80:'))
  .map((a) => (a.family === 'IPv6' ? `[${a.address}]` : a.address))

for (const host of [
  '127.0.0.1',
  '[::1]',
  '[::ffff:127.0.0.1]',
  '2130706433',
  '169.254.169.254',
  ...ownNonLoopbackAddresses,
]) {
  test(`内部の番地 ${host} への CONNECT と平文の HTTP は、理由 internal-address で断る`, async () => {
    const connectRefused = await curl(`http://${host}:9/`, { args: ['-p'] })
    expect(connectRefused.connect).toBe(403)
    expect(lastEvent()).toMatchObject({ kind: 'refused', status: 403, reason: 'internal-address' })
    const plainRefused = await curl(`http://${host}:9/`)
    expect(plainRefused.code).toBe(403)
    expect(lastEvent()).toMatchObject({ kind: 'refused', status: 403, reason: 'internal-address' })
  })
}

test('公開と内部の番地が混ざった答えは断り、名前は 1 要求で 1 回だけ引く', async () => {
  lookups.length = 0
  expect((await curl('http://mixed.test:9/', { args: ['-p'] })).connect).toBe(403)
  expect(lastEvent()).toMatchObject({ reason: 'internal-address', host: 'mixed.test' })
  expect(lookups).toEqual(['mixed.test'])
  expect((await curl('http://mixed.test:9/')).code).toBe(403)
  expect(lookups).toEqual(['mixed.test', 'mixed.test'])
})

for (const [name, address, family] of [
  ['nat64-local', '64:ff9b:1::7f00:1', 6],
  ['siit', '::ffff:0:7f00:1', 6],
  ['teredo', '2001:0:4136:e378:8000:63bf:80ff:fffe', 6],
  ['site-local', 'fec0::1', 6],
  ['discard', '100::1', 6],
  ['ietf-assignments', '192.0.0.8', 4],
] as const) {
  test(`番地の範囲 ${name} の答えは、理由 internal-address で断る`, async () => {
    answers[`${name}.test`] = [{ address, family }]
    expect((await curl(`http://${name}.test:9/`, { args: ['-p'] })).connect).toBe(403)
    expect(lastEvent()).toMatchObject({ kind: 'refused', reason: 'internal-address' })
    expect((await curl(`http://${name}.test:9/`)).code).toBe(403)
    expect(lastEvent()).toMatchObject({ kind: 'refused', reason: 'internal-address' })
  })
}

test('名前を引けない宛先は、理由なしで断る', async () => {
  expect((await curl('http://nxdomain.test:9/', { args: ['-p'] })).connect).toBe(403)
  expect(lastEvent()).toEqual({ kind: 'refused', status: 403, host: 'nxdomain.test', port: 9 })
})

for (const name of ['denied.test', 'DENIED.test', 'denied.test.', 'DENIED.test..']) {
  for (const port of [80, 443, 8443]) {
    test(`Denied Host ${name}:${port} への CONNECT は、Connection の宛先でも理由 denied-host で断る`, async () => {
      expect((await curl(`https://${name}:${port}/`)).connect).toBe(403)
      expect(lastEvent()).toMatchObject({ kind: 'refused', status: 403, reason: 'denied-host' })
    })
  }
  test(`Denied Host ${name} への平文の HTTP は、どの method でも理由 denied-host で断る`, async () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
      const r = await curl(`http://${name}/`, { args: ['-X', method] })
      expect(r.code).toBe(403)
      expect(lastEvent()).toMatchObject({ kind: 'refused', status: 403, reason: 'denied-host' })
    }
  })
}

for (const name of ['kurumi.internal', 'KURUMI.internal.']) {
  test(`Internal API の名前 ${name} への要求は、どの port でも理由 internal-api で断り、応答の header に理由を載せる`, async () => {
    for (const url of [`https://${name}/`, `https://${name}:8443/`, `http://${name}:80/`]) {
      const connect = await curl(url, { args: ['-p', '-D', '-'] })
      expect(connect.connect).toBe(403)
      expect(connect.body).toContain('x-kurumi-refused: internal-api')
      expect(lastEvent()).toMatchObject({ kind: 'refused', status: 403, reason: 'internal-api' })
    }
    const plain = await curl(`http://${name}/`, { args: ['-D', '-'] })
    expect(plain.code).toBe(403)
    expect(plain.body).toContain('x-kurumi-refused: internal-api')
    expect(lastEvent()).toMatchObject({ kind: 'refused', status: 403, reason: 'internal-api' })
  })
}

test('公開の宛先からの 3xx は追わず、そのまま返す', async () => {
  const r = await curl('http://public.test/redirect')
  expect(r.code).toBe(302)
})

test('絶対形式でない要求は 403、http 以外の scheme は 400 で断る', async () => {
  const auth = `Proxy-Authorization: Basic ${Buffer.from(`kurumi:${token}`).toString('base64')}`
  const raw = (target: string) =>
    new Promise<string>((resolve) => {
      const s = netConnect(proxyPort, '127.0.0.1', () =>
        s.write(`GET ${target} HTTP/1.1\r\nHost: x\r\n${auth}\r\n\r\n`),
      )
      let out = ''
      s.on('data', (c) => (out += c))
      s.on('close', () => resolve(out.split('\r\n')[0]!))
    })
  expect(await raw('/')).toBe('HTTP/1.1 403 Forbidden')
  expect(await raw('https://public.test/')).toBe('HTTP/1.1 400 Bad Request')
})

test('TLS を解いた後の絶対形式の要求は、Connection の宛先でも 400 で断る', async () => {
  const socket = netConnect(proxyPort, '127.0.0.1')
  const proof = Buffer.from(`kurumi:${token}`).toString('base64')
  socket.write(
    `CONNECT api.example.test:443 HTTP/1.1\r\nProxy-Authorization: Basic ${proof}\r\n\r\n`,
  )
  await once(socket, 'data')
  const tls = tlsConnect({
    socket,
    servername: 'api.example.test',
    ca: readFileSync(ca.bundlePath),
  })
  await once(tls, 'secureConnect')
  tls.write('GET http://elsewhere.test/ HTTP/1.1\r\nHost: elsewhere.test\r\n\r\n')
  const [reply] = await once(tls, 'data')
  tls.destroy()
  expect(String(reply).split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request')
  expect(lastEvent()).toMatchObject({ kind: 'refused', status: 400, host: 'api.example.test' })
})

test('記録に秘密とクエリは出ない', async () => {
  await curl('https://api.example.test/q?token=abc')
  const text = JSON.stringify(events)
  expect(text).not.toContain(secret)
  expect(text).not.toContain('token=abc')
  expect(events).toContainEqual(
    expect.objectContaining({ kind: 'sent', connection: 'example', path: '/q', status: 201 }),
  )
})

// fresh.example.test は、証明書を発行する間に利用側の EOF が届くよう、ほかの試験で使わない
for (const [when, host] of [
  ['受ける前', 'fresh.example.test:443'],
  ['受けた後', 'api.example.test:443'],
] as const)
  test(`Connection の宛先への CONNECT で、利用側が応答を${when}に送信を閉じたら、Gateway も接続を閉じる`, async () => {
    const client = netConnect(join(dir, 'gateway.sock'))
    await once(client, 'connect')
    const closed = once(client, 'close').then(() => 'closed')
    client.resume()
    const replied = once(client, 'data')
    const proof = Buffer.from(`kurumi:${token}`).toString('base64')
    client.write(`CONNECT ${host} HTTP/1.1\r\nProxy-Authorization: Basic ${proof}\r\n\r\n`)
    if (when === '受けた後') await replied
    client.end()
    expect(await Promise.race([closed, Bun.sleep(2000).then(() => 'open')])).toBe('closed')
    client.destroy()
  })

test('上流が応答の途中で切れたら、利用側の接続も切る', async () => {
  const r = await curl('https://api.example.test/truncate', { args: ['-m', '10'] })
  // 切れ方で 18 か 56 になる。28（時間切れ）なら利用側が待たされている
  expect([18, 56]).toContain(r.exit)
})

test('利用側が切れたら、上流への要求も止める', async () => {
  const r = await curl('https://api.example.test/stream', { args: ['-m', '1'] })
  expect(r.exit).toBe(28)
  expect(
    await Promise.race([
      streamClosed.promise.then(() => 'closed'),
      Bun.sleep(3000).then(() => 'open'),
    ]),
  ).toBe('closed')
})

test('Connection ヘッダーが名指した区間だけのヘッダーは、上流へ送らない', async () => {
  const r = await curl('https://api.example.test/hop', {
    args: ['-H', 'connection: x-hop', '-H', 'x-hop: 1', '-H', 'x-kept: 1'],
  })
  const { headers } = JSON.parse(r.body)
  expect(headers['x-hop']).toBeUndefined()
  expect(headers['x-kept']).toBe('1')
})

test('Connection ヘッダーが本文の長さを名指しても、長さは消さない', async () => {
  const r = await curl('https://api.example.test/len', {
    args: ['-H', 'connection: content-length', '-d', 'hello'],
  })
  const seen = JSON.parse(r.body)
  expect(seen.headers['content-length']).toBe('5')
  expect(seen.body).toBe('hello')
})

test('止めた後は、どの要求も通らない', async () => {
  const otherSocket = join(dir, 'other.sock')
  const other = await startCredentialGateway({
    ca,
    tmpDir: join(dir, 'tmp'),
    proxyToken: token,
    socketPath: otherSocket,
    credentials: new Map(),
    deniedHosts: new Set(),
  })
  const forwarded = await forwardTo(otherSocket)
  other.stop()
  const proc = Bun.spawn(
    [
      'curl',
      '-s',
      '--proxy',
      `http://kurumi:${token}@127.0.0.1:${forwarded.port}`,
      'https://example.com/',
    ],
    { stdout: 'ignore', stderr: 'ignore' },
  )
  expect(await proc.exited).not.toBe(0)
  forwarded.server.close()
})

const revocable = (name: string, revoked: AbortSignal) => {
  const socketPath = join(dir, `${name}.sock`)
  const start = () =>
    startCredentialGateway({
      ca,
      tmpDir: join(dir, 'tmp'),
      proxyToken: token,
      socketPath,
      credentials: new Map<HostPortKey, Credential>([
        [
          'api.example.test:443',
          {
            connection: 'example',
            attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
            secret,
          },
        ],
      ]),
      deniedHosts: new Set(),
      upstreams: { 'api.example.test:443': echoUrl },
      revoked,
    })
  return { socketPath, start }
}

const connects = (socketPath: string) =>
  new Promise<boolean>((resolve) => {
    const s = netConnect(socketPath)
    s.once('connect', () => (s.destroy(), resolve(true)))
    s.once('error', () => resolve(false))
  })

describe('取り消しの合図', () => {
  test('起動の前に出ていれば、待ち受けを始めず、起動は失敗する', async () => {
    const { socketPath, start } = revocable('before', AbortSignal.abort())
    const failure = await start().then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(failure).toBeDefined()
    expect(await connects(socketPath)).toBe(false)
  })

  test('起動の途中で出れば、起動は終わるが、何も受け付けない', async () => {
    const controller = new AbortController()
    const { socketPath, start } = revocable('during', controller.signal)
    const starting = start()
    controller.abort()
    await starting
    expect(await connects(socketPath)).toBe(false)
  })

  test('通信の中で出れば、開いた中継がその場で切れ、以後の要求も通らない', async () => {
    const controller = new AbortController()
    const { socketPath, start } = revocable('relay', controller.signal)
    await start()
    const forwarded = await forwardTo(socketPath)
    const run = (url: string) =>
      Bun.spawn(
        [
          'curl',
          '-s',
          '-N',
          '--max-time',
          '20',
          '--proxy',
          `http://kurumi:${token}@127.0.0.1:${forwarded.port}`,
          '--cacert',
          ca.bundlePath,
          url,
        ],
        { stdout: 'pipe', stderr: 'ignore' },
      )
    const open = run('https://api.example.test/stream')
    const reader = open.stdout.getReader()
    expect((await reader.read()).done).toBe(false)
    const abortedAt = Date.now()
    controller.abort()
    expect(await open.exited).not.toBe(0)
    expect(Date.now() - abortedAt).toBeLessThan(5000)
    const later = run('https://api.example.test/after')
    expect(await later.exited).not.toBe(0)
    forwarded.server.close()
  })
})

test('ソケットで待ち受けられなければ、起動はパスを示して失敗する', async () => {
  const socketPath = join(dir, 'missing', 'gateway.sock')
  const failure = await startCredentialGateway({
    ca,
    tmpDir: join(dir, 'tmp'),
    proxyToken: token,
    socketPath,
    credentials: new Map(),
    deniedHosts: new Set(),
  }).then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(failure instanceof Error && failure.message).toContain(socketPath)
})
