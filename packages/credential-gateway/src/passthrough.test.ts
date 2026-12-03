import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as httpServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer as tcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Exit, Scope } from 'effect'

import { ensureCa, issueLeaf } from './ca.ts'
import { candidateSeed } from './candidate-seed.ts'
import { startCredentialGateway } from './gateway.ts'
import { makeTerminators } from './terminators.ts'
import { memoryPorts } from './testing.ts'

const upstreamHosts = ['api.anthropic.com', 'github.com', 'api.github.com']
const dir = mkdtempSync(join(tmpdir(), 'kurumi-passthrough-test-'))
const scope = Scope.makeUnsafe()

const seenTargets: string[] = []
let streamFinished = false
const bodies: { bytes: number; sha256: string }[] = []
const http = httpServer((req, res) => {
  if (req.url === '/stream') {
    res.write('first\n')
    let n = 0
    const timer = setInterval(() => {
      res.write('more\n')
      if (++n === 5) {
        clearInterval(timer)
        streamFinished = true
        res.end()
      }
    }, 200)
    res.on('close', () => clearInterval(timer))
    return
  }
  if (req.url === '/cookies') {
    res.setHeader('set-cookie', ['a=1', 'b=2'])
    res.end('ok')
    return
  }
  if (req.method === 'POST' || req.method === 'PUT') {
    const hash = createHash('sha256')
    let bytes = 0
    req.on('data', (d: Buffer) => ((bytes += d.length), hash.update(d)))
    req.on('end', () => {
      bodies.push({ bytes, sha256: hash.digest('hex') })
      res.end('ok')
    })
    return
  }
  seenTargets.push(req.url ?? '')
  res.end('ok')
})

let received = 0
const flaky = tcpServer((s) => {
  s.on('error', () => {})
  s.on('data', (d) => {
    if (!/^(GET|PUT) /.test(d.toString())) return
    received += 1
    if (received === 1)
      s.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok')
    else s.destroy()
  })
})

const listening = (s: { listen: (port: number, host: string, cb: () => void) => unknown }) =>
  new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
const portOf = (s: { address: () => unknown }) => {
  const a = s.address()
  if (a === null || typeof a !== 'object' || !('port' in a) || typeof a.port !== 'number')
    throw new Error('no address')
  return a.port
}

let gatewayPort = 0
let flakyGatewayPort = 0
let bundlePath = ''

beforeAll(async () => {
  await Promise.all([listening(http), listening(flaky)])
  const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
  bundlePath = ca.bundlePath
  const start = async (base: string) => {
    const gw = await Effect.runPromise(
      startCredentialGateway({
        port: 0,
        ca,
        ports: memoryPorts(candidateSeed({ a: { model: 'm', github: 'g' } })),
        upstreams: Object.fromEntries(upstreamHosts.map((h) => [`${h}:443`, base])),
        log: () => {},
      }).pipe(Scope.provide(scope)),
    )
    await Effect.runPromise(gw.register({ token: 'tok', turnId: 1, agent: 'a' }))
    return gw.port
  }
  gatewayPort = await start(`http://127.0.0.1:${portOf(http)}`)
  flakyGatewayPort = await start(`http://127.0.0.1:${portOf(flaky)}`)
})

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  http.closeAllConnections()
  http.close()
  flaky.close()
  rmSync(dir, { recursive: true, force: true })
})

const curlArgs = (port: number, args: string[]) => [
  'curl',
  '-sS',
  '--max-time',
  '20',
  '--path-as-is',
  '--cacert',
  bundlePath,
  ...args,
  '--proxy',
  `http://turn:tok@127.0.0.1:${port}`,
]

const curl = async (port: number, args: string[]) => {
  const proc = Bun.spawn(curlArgs(port, args), { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited])
  return { stdout, stderr }
}

describe('復号した要求の中継', () => {
  test('path は畳まず、そのままの書き方で上流に届く', async () => {
    for (const target of ['/a%41b?x=1', '/a;b/c', '/a+b?q=%2F'])
      await curl(gatewayPort, [`https://api.github.com${target}`])
    expect(seenTargets).toEqual(['/a%41b?x=1', '/a;b/c', '/a+b?q=%2F'])
  })

  test.each(['GET', 'PUT'])(
    '上流が 2 件目を読んで応答せずに切っても、%s は 1 回しか届かず 502 になる',
    async (method) => {
      received = 0
      const args = (u: string) =>
        method === 'PUT'
          ? ['-X', 'PUT', '-d', 'x', '-w', '%{http_code}', u]
          : ['-w', '%{http_code}', u]
      const first = await curl(flakyGatewayPort, args('https://github.com/1'))
      expect(first.stdout).toEndWith('200')
      await Bun.sleep(100)
      const before = received
      const second = await curl(flakyGatewayPort, args('https://github.com/2'))
      expect(second.stdout).toEndWith('502')
      await Bun.sleep(300)
      expect(received - before).toBe(1)
    },
  )

  test('応答の set-cookie は複数がそのまま届く', async () => {
    const r = await curl(gatewayPort, ['-i', 'https://api.github.com/cookies'])
    expect(r.stdout.toLowerCase()).toContain('set-cookie: a=1')
    expect(r.stdout.toLowerCase()).toContain('set-cookie: b=2')
  })

  test('逐次の応答は、溜めずにクライアントへ流れる', async () => {
    streamFinished = false
    const proc = Bun.spawn(curlArgs(gatewayPort, ['-N', 'https://api.anthropic.com/stream']), {
      stdout: 'pipe',
    })
    const first = await proc.stdout.getReader().read()
    expect(new TextDecoder().decode(first.value)).toContain('first')
    expect(streamFinished).toBe(false)
    proc.kill()
  })

  test('数 MB の要求の本文が、そのまま上流に届く', async () => {
    const data = crypto.getRandomValues(new Uint8Array(6 * 1024 * 1024))
    const file = join(dir, 'big.bin')
    writeFileSync(file, data)
    bodies.length = 0
    for (const method of ['POST', 'PUT'])
      await curl(gatewayPort, ['-X', method, '--data-binary', `@${file}`, 'https://github.com/up'])
    const sha256 = createHash('sha256').update(data).digest('hex')
    expect(bodies).toEqual([
      { bytes: data.length, sha256 },
      { bytes: data.length, sha256 },
    ])
  })
})

describe('宛先ごとの待ち受け', () => {
  test('初めての宛先への同時の接続で、葉の証明書と待ち受けは 1 回だけ作られる', async () => {
    const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
    const issued: (readonly string[])[] = []
    const t = makeTerminators(
      ca,
      () => {},
      (c, hosts) => (issued.push(hosts), issueLeaf(c, hosts)),
    )
    const ts = await Promise.all(Array.from({ length: 5 }, () => t.open('new.example.test')))
    expect(issued).toEqual([['new.example.test']])
    expect(new Set(ts.map((x) => x.port)).size).toBe(1)
    const other = await t.open('other.example.test')
    expect(other.port).not.toBe(ts[0]!.port)
    expect(issued.length).toBe(2)
    t.stop()
  })

  test('処理が throw しても、400 で切って、次の要求に答える', async () => {
    const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
    let calls = 0
    const t = makeTerminators(ca, async (_req, res) => {
      if (++calls === 1) throw new Error('broken')
      res.end('ok')
    })
    const { port } = await t.open('x.example.test')
    const get = () =>
      new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        const req = httpsRequest(
          { host: '127.0.0.1', port, servername: 'x.example.test', ca: ca.certPem, agent: false },
          (res) => {
            let body = ''
            res.on('data', (d) => (body += d))
            res.on('end', () => resolve({ status: res.statusCode, body }))
          },
        )
        req.on('error', reject)
        req.end()
      })
    expect((await get()).status).toBe(400)
    expect(await get()).toEqual({ status: 200, body: 'ok' })
    t.stop()
  })
})
