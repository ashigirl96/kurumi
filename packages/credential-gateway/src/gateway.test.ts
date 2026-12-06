import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Credential, HostPortKey } from '@kurumi/connections/model'

import { type CaFiles, ensureCa } from './ca.ts'
import { type CredentialGateway, type GatewayEvent, startCredentialGateway } from './gateway.ts'

const portOf = (server: Server) => {
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('not listening')
  return address.port
}

const token = 'turn-token'
const secret = 'real-secret-value'
let dir: string
let ca: CaFiles
let echo: Server
let echoUrl: string
let gateway: CredentialGateway
const events: GatewayEvent[] = []
const streamClosed = Promise.withResolvers<void>()

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kurumi-gateway-'))
  ca = await ensureCa(join(dir, 'ca'))
  echo = createServer((req, res) => {
    if (req.url === '/truncate') {
      res.writeHead(200, { 'content-length': '1000' }).write('partial')
      setTimeout(() => req.socket.destroy(), 50)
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
      'git.example.test:443',
      { connection: 'git', attach: { kind: 'basic', username: 'x-access-token' }, secret },
    ],
  ])
  gateway = await startCredentialGateway({
    ca,
    proxyToken: token,
    credentials,
    log: (e) => events.push(e),
    upstreams: { 'api.example.test:443': echoUrl, 'git.example.test:443': echoUrl },
  })
})

afterAll(() => {
  gateway.stop()
  echo.close()
  rmSync(dir, { recursive: true, force: true })
})

const curl = async (url: string, { auth = `kurumi:${token}`, args = [] as string[] } = {}) => {
  const proc = Bun.spawn(
    [
      'curl',
      '-s',
      '--proxy',
      `http://${auth}@127.0.0.1:${gateway.port}`,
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

test('Connection に無い宛先と平文の HTTP には繋がない', async () => {
  expect((await curl('https://example.com/')).connect).toBe(403)
  expect((await curl('https://api.example.test:8443/')).connect).toBe(403)
  expect((await curl('http://api.example.test/')).code).toBe(403)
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
  const other = await startCredentialGateway({
    ca,
    proxyToken: token,
    credentials: new Map(),
  })
  other.stop()
  const proc = Bun.spawn(
    [
      'curl',
      '-s',
      '--proxy',
      `http://kurumi:${token}@127.0.0.1:${other.port}`,
      'https://example.com/',
    ],
    { stdout: 'ignore', stderr: 'ignore' },
  )
  expect(await proc.exited).not.toBe(0)
})
