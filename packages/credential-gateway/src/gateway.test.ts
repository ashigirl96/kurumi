import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Exit, Scope } from 'effect'

import { ensureCa, issueLeaf } from './ca.ts'
import { candidateSeed } from './candidate-seed.ts'
import { type GatewayLog, isDeniedAddress, startCredentialGateway } from './gateway.ts'
import type { CheckOwner } from './request.ts'
import { memoryPorts } from './testing.ts'

const anthropic = 'ANTHROPIC_OAUTH_CANARY'
const github = 'GITHUB_PAT_CANARY'
const workAnthropic = 'WORK_ANTHROPIC_OAUTH_CANARY'
const workGithub = 'WORK_GITHUB_PAT_CANARY'
const hosts = ['api.anthropic.com', 'github.com', 'api.github.com'] as const
const seed = candidateSeed({
  personal: { model: anthropic, github },
  work: { model: workAnthropic, github: workGithub },
  'model-only': { model: workAnthropic },
})
// 割り当てていない宛先は、Egress Policy が通すかどうかで決まる。この 2 つの Agent は絞ってある。
const restricted = new Set(['model-only', 'unknown'])
const egress = (agent: string) => (restricted.has(agent) ? 'deny' : 'allow')

const logs: GatewayLog[] = []
const mainPorts = memoryPorts({ ...seed, egress })
const scope = Scope.makeUnsafe()
const dir = mkdtempSync(join(tmpdir(), 'kurumi-gateway-test-'))

let upstreamHits = 0
let streamCancelled = false
const upstream = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 255,
  fetch(req) {
    const url = new URL(req.url)
    upstreamHits += 1
    if (url.pathname.endsWith('/stream')) {
      return new Response(
        new ReadableStream({
          async pull(c) {
            await Bun.sleep(100)
            c.enqueue(new TextEncoder().encode('chunk\n'))
          },
          cancel: () => void (streamCancelled = true),
        }),
      )
    }
    return Response.json({
      path: url.pathname,
      host: req.headers.get('host'),
      authorization: req.headers.get('authorization'),
      apiKey: req.headers.get('x-api-key'),
      proxyAuthorization: req.headers.get('proxy-authorization'),
    })
  },
})

const slowTcp = createServer((s) => {
  s.on('error', () => {})
  const timer = setInterval(() => s.write('tick\n'), 50)
  s.on('close', () => clearInterval(timer))
}).listen(0, '127.0.0.1')
const slowPort = () => {
  const a = slowTcp.address()
  return a !== null && typeof a === 'object' ? a.port : 0
}

let gatewayPort = 0
let bundlePath = ''
let register: (token: string, turnId: number, agent?: string) => Promise<void>
let registerCheck: (token: string, owner: CheckOwner) => Promise<unknown>
let revoke: (token: string) => Promise<void>

beforeAll(async () => {
  const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
  bundlePath = ca.bundlePath
  const base = `http://127.0.0.1:${upstream.port}`
  const gateway = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      ports: mainPorts,
      upstreams: Object.fromEntries(hosts.map((h) => [`${h}:443`, `${base}/${h}`])),
      connectTo: (host, port) =>
        host === 'slow.test'
          ? { host: '127.0.0.1', port: slowPort() }
          : host === 'plain.test'
            ? { host: '127.0.0.1', port: upstream.port! }
            : { host, port },
      log: (e) => void logs.push(e),
    }).pipe(Scope.provide(scope)),
  )
  gatewayPort = gateway.port
  register = (token, turnId, agent = 'personal') =>
    Effect.runPromise(gateway.register({ token, turnId, agent }))
  registerCheck = (token, owner) =>
    Effect.runPromise(gateway.registerCheck({ token, agent: 'personal', owner }))
  revoke = (token) => Effect.runPromise(gateway.revoke(token))
})

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  void upstream.stop(true)
  slowTcp.close()
  rmSync(dir, { recursive: true, force: true })
})

const proxyUrl = (token: string) => `http://turn:${token}@127.0.0.1:${gatewayPort}`

const curl = async (args: string[], token: string) => {
  const proc = Bun.spawn(['curl', '-sS', '--max-time', '20', '--cacert', bundlePath, ...args], {
    env: { PATH: process.env['PATH'] ?? '', HTTPS_PROXY: proxyUrl(token) },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    proc.stdout.text(),
    proc.stderr.text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}

const rawRequest = (head: string) =>
  new Promise<string>((resolve) => {
    const s = connect(gatewayPort, '127.0.0.1')
    let out = ''
    s.on('data', (d) => (out += d))
    s.on('close', () => resolve(out))
    s.on('error', () => {})
    s.write(head)
  })

const connectHead = (target: string, token?: string) =>
  `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${token ? `Proxy-Authorization: Basic ${btoa(`turn:${token}`)}\r\n` : ''}\r\n`

const expectAuthorization = async (host: string, token: string, expected: string | null) => {
  const r = await curl(['-H', 'Authorization: Bearer container-fake', `https://${host}/a`], token)
  expect(r.code).toBe(0)
  expect(JSON.parse(r.stdout)).toMatchObject({ authorization: expected })
}

describe('Credential Gateway', () => {
  test('トークンが無い、または知らないと 407 と Proxy-Authenticate を返す', async () => {
    for (const token of [undefined, 'unknown-token']) {
      const res = await rawRequest(connectHead('api.anthropic.com:443', token))
      expect(res).toStartWith('HTTP/1.1 407')
      expect(res).toContain('Proxy-Authenticate: Basic')
    }
    const plain = await rawRequest('GET http://plain.test/x HTTP/1.1\r\nHost: plain.test\r\n\r\n')
    expect(plain).toStartWith('HTTP/1.1 407')
    expect(logs.filter((e) => e.kind === 'deny').length).toBe(3)
  })

  test('Wake Check の登録の token は、プロキシの認証に通らず、知らない token と同じに 407 になる', async () => {
    const owners: readonly CheckOwner[] = [
      { kind: 'occurrence', occurrenceId: 1 },
      { kind: 'trial', turnId: 2 },
    ]
    for (const owner of owners) {
      const token = `t-check-${owner.kind}`
      await registerCheck(token, owner)
      const tunnel = await rawRequest(connectHead('api.anthropic.com:443', token))
      expect(tunnel).toStartWith('HTTP/1.1 407')
      const plain = await rawRequest(
        `GET http://plain.test/x HTTP/1.1\r\nHost: plain.test\r\nProxy-Authorization: Basic ${btoa(`turn:${token}`)}\r\n\r\n`,
      )
      expect(plain).toStartWith('HTTP/1.1 407')
      const entrance = await rawRequest(
        `POST http://kurumi.invalid/v1/call HTTP/1.1\r\nHost: kurumi.invalid\r\nProxy-Authorization: Basic ${btoa(`turn:${token}`)}\r\nContent-Length: 2\r\n\r\n{}`,
      )
      expect(entrance).toStartWith('HTTP/1.1 407')
      await revoke(token)
    }
    expect(mainPorts.seen.filter((r) => r.entry.occurrenceId !== undefined)).toEqual([])
  })

  test('3 つの宛先に本物の資格情報を差し込み、client の Authorization は上流に届かない', async () => {
    await register('t-inject', 1)
    const cases: [string, string][] = [
      ['api.anthropic.com', `Bearer ${anthropic}`],
      ['github.com', `Basic ${btoa(`x-access-token:${github}`)}`],
      ['api.github.com', `Bearer ${github}`],
    ]
    for (const [host, expected] of cases) {
      const r = await curl(
        [
          '-H',
          'Authorization: Bearer container-fake',
          '-H',
          'X-Api-Key: container-fake',
          `https://${host}/v1/x`,
        ],
        't-inject',
      )
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout)).toMatchObject({
        path: `/${host}/v1/x`,
        authorization: expected,
        proxyAuthorization: null,
      })
      expect(mainPorts.seen).toContainEqual({
        entry: expect.objectContaining({
          route: 'cli',
          turnId: 1,
          connectionId: expect.any(String),
          decision: 'allow',
          rule: 'default',
          host,
          port: 443,
          method: 'GET',
          path: '/v1/x',
        }),
        result: expect.objectContaining({ outcome: 'sent', status: 200 }),
      })
    }
  })

  test('2 つの Agent のターンには、それぞれ自分の Agent の資格情報だけを差し込む', async () => {
    await register('t-personal', 4, 'personal')
    await register('t-work', 5, 'work')
    await expectAuthorization('api.anthropic.com', 't-personal', `Bearer ${anthropic}`)
    await expectAuthorization('api.anthropic.com', 't-work', `Bearer ${workAnthropic}`)
    await expectAuthorization('api.github.com', 't-personal', `Bearer ${github}`)
    await expectAuthorization('api.github.com', 't-work', `Bearer ${workGithub}`)
    await expectAuthorization(
      'github.com',
      't-work',
      `Basic ${btoa(`x-access-token:${workGithub}`)}`,
    )
  })

  test('割り当ての無い宛先と、割り当ての無い Agent の宛先へは、何も差し込まず、絞った Agent は通さない', async () => {
    await register('t-model-only', 6, 'model-only')
    await register('t-unknown', 7, 'unknown')
    await expectAuthorization('api.anthropic.com', 't-model-only', `Bearer ${workAnthropic}`)
    const hits = upstreamHits
    for (const host of ['github.com', 'api.github.com'])
      expect((await curl([`https://${host}/a`], 't-model-only')).code).not.toBe(0)
    for (const host of hosts)
      expect((await curl([`https://${host}/a`], 't-unknown')).code).not.toBe(0)
    expect(upstreamHits).toBe(hits)
  })

  test('絶対形式の request-target は、3 つの宛先でも上流に届かず 403 になる', async () => {
    const hits = upstreamHits
    for (const target of ['http://other.example.test/x', 'https://other.example.test:8443/x?y=1']) {
      const r = await curl(
        ['--request-target', target, '-w', '%{http_code}', 'https://api.github.com/'],
        't-inject',
      )
      expect(r.stdout).toEndWith('403')
    }
    expect(upstreamHits).toBe(hits)
  })

  test('宛先は CONNECT の宛先で決まり、Host ヘッダーでは変えられない', async () => {
    const r = await curl(['-H', 'Host: github.com', 'https://api.anthropic.com/h'], 't-inject')
    expect(JSON.parse(r.stdout)).toMatchObject({
      path: '/api.anthropic.com/h',
      authorization: `Bearer ${anthropic}`,
    })
  })

  test('ほかの宛先は復号せずに tunnel で通り、宛先がログに出る', async () => {
    const r = await curl(
      [
        '-p',
        '-x',
        proxyUrl('t-inject'),
        '-H',
        'Authorization: Bearer container-fake',
        'http://plain.test:8080/t',
      ],
      't-inject',
    )
    expect(JSON.parse(r.stdout)).toMatchObject({
      path: '/t',
      authorization: 'Bearer container-fake',
    })
    expect(mainPorts.seen).toContainEqual({
      entry: expect.objectContaining({
        route: 'egress',
        turnId: 1,
        host: 'plain.test',
        port: 8080,
        method: null,
        path: null,
      }),
      result: { outcome: 'sent' },
    })
  })

  test('平文の HTTP を転送し、ログに出す', async () => {
    const r = await curl(['-x', proxyUrl('t-inject'), 'http://plain.test:8080/p?q=1'], 't-inject')
    expect(JSON.parse(r.stdout)).toMatchObject({ path: '/p', proxyAuthorization: null })
    expect(mainPorts.seen).toContainEqual({
      entry: expect.objectContaining({
        route: 'egress',
        turnId: 1,
        host: 'plain.test',
        port: 8080,
        method: 'GET',
        path: '/p',
      }),
      result: { outcome: 'sent', status: 200 },
    })
  })

  test('取り消しで、確立済みの tunnel と復号中の stream が切れ、そのトークンは 407 になる', async () => {
    await register('t-revoke', 2)
    const tunnel = connect(gatewayPort, '127.0.0.1')
    tunnel.on('error', () => {})
    const tunnelOpen = new Promise<void>((r) => tunnel.once('data', () => r()))
    const tunnelClosed = new Promise<void>((r) => tunnel.once('close', () => r()))
    tunnel.write(connectHead('slow.test:9000', 't-revoke'))
    await tunnelOpen

    const stream = Bun.spawn(
      [
        'curl',
        '-sS',
        '-N',
        '--max-time',
        '20',
        '--cacert',
        bundlePath,
        'https://api.anthropic.com/stream',
      ],
      {
        env: { PATH: process.env['PATH'] ?? '', HTTPS_PROXY: proxyUrl('t-revoke') },
        stdout: 'pipe',
        stderr: 'ignore',
      },
    )
    await stream.stdout.getReader().read()

    await revoke('t-revoke')
    await tunnelClosed
    expect(await stream.exited).not.toBe(0)
    await Bun.sleep(200)
    expect(streamCancelled).toBe(true)
    expect(logs.find((e) => e.kind === 'revoke' && e.turnId === 2)).toMatchObject({
      sockets: expect.any(Number),
    })

    const again = await rawRequest(connectHead('slow.test:9000', 't-revoke'))
    expect(again).toStartWith('HTTP/1.1 407')
  })

  test('取り消したトークンは別のターンとしても使えず、記録のターンの id は登録したものだけになる', async () => {
    await register('t-other', 3)
    const hits = upstreamHits
    const reused = await curl(['https://api.anthropic.com/again'], 't-revoke')
    expect(reused.code).not.toBe(0)
    expect(upstreamHits).toBe(hits)
    const ok = await curl(['https://api.anthropic.com/again'], 't-other')
    expect(ok.code).toBe(0)
    const ids = new Set([
      ...logs.flatMap((e) => ('turnId' in e && e.turnId !== undefined ? [e.turnId] : [])),
      ...mainPorts.seen.flatMap((r) => (r.entry.turnId === undefined ? [] : [r.entry.turnId])),
    ])
    expect([...ids].toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  test('ログと記録に資格情報とトークンを出さない', () => {
    const text = JSON.stringify([logs, mainPorts.seen])
    for (const secret of [
      anthropic,
      github,
      workAnthropic,
      workGithub,
      't-inject',
      't-revoke',
      't-other',
      't-work',
    ])
      expect(text).not.toContain(secret)
  })
})

const statusVia = async (args: string[]) => {
  const proc = Bun.spawn(
    ['curl', '-sS', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '10', ...args],
    { env: { PATH: process.env['PATH'] ?? '' }, stdout: 'pipe', stderr: 'pipe' },
  )
  const [stdout, stderr] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited])
  return `${stdout}${stderr}`
}

const withGateway = async (
  connectTo: ((host: string, port: number) => Promise<{ host: string; port: number }>) | undefined,
  fn: (gw: {
    port: number
    register: (token: string) => Promise<void>
    revoke: (token: string) => Promise<void>
  }) => Promise<void>,
) => {
  const gScope = Scope.makeUnsafe()
  const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
  const gw = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      ports: memoryPorts(seed),
      ...(connectTo ? { connectTo } : {}),
      log: () => {},
    }).pipe(Scope.provide(gScope)),
  )
  try {
    await fn({
      port: gw.port,
      register: (token) => Effect.runPromise(gw.register({ token, turnId: 1, agent: 'personal' })),
      revoke: (token) => Effect.runPromise(gw.revoke(token)),
    })
  } finally {
    await Effect.runPromise(Scope.close(gScope, Exit.void))
  }
}

const rawVia = (port: number, head: string) =>
  new Promise<string>((resolve) => {
    const s = connect(port, '127.0.0.1')
    let out = ''
    s.on('data', (d) => (out += d))
    s.on('close', () => resolve(out))
    s.on('error', () => {})
    s.write(head)
  })

test('葉の証明書は SHA-256 で署名される（SHA-1 は GnuTLS の git に拒まれる）', async () => {
  const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
  const leaf = await issueLeaf(ca, hosts)
  const proc = Bun.spawn(['openssl', 'x509', '-noout', '-text'], {
    stdin: new Blob([leaf.cert]),
    stdout: 'pipe',
  })
  expect(await new Response(proc.stdout).text()).toContain('Signature Algorithm: ecdsa-with-SHA256')
})

describe('Credential Gateway の宛先検査', () => {
  test('公開の IPv4 と IPv6 の番地は通し、内部の範囲と IPv4 を写した IPv6 は拒む', () => {
    expect(isDeniedAddress('104.20.23.154', 4)).toBe(false)
    expect(isDeniedAddress('2606:4700:10::6814:179a', 6)).toBe(false)
    for (const [address, family] of [
      ['224.0.0.1', 4],
      ['198.18.0.1', 4],
      ['127.0.0.1', 4],
      ['::1', 6],
      ['fe80::1', 6],
      ['::ffff:104.20.23.154', 6],
    ] as const)
      expect(isDeniedAddress(address, family)).toBe(true)
  })

  test('loopback への CONNECT と平文の転送は 403 になり、待ち受けに接続が届かない', async () => {
    let accepted = 0
    const victim = createServer((s) => {
      accepted += 1
      s.destroy()
    }).listen(0, '127.0.0.1')
    await new Promise((r) => victim.once('listening', r))
    const a = victim.address()
    const victimPort = a !== null && typeof a === 'object' ? a.port : 0

    const guardPorts = memoryPorts(seed)
    const guardScope = Scope.makeUnsafe()
    const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
    const guarded = await Effect.runPromise(
      startCredentialGateway({
        port: 0,
        ca,
        ports: guardPorts,
        log: () => {},
      }).pipe(Scope.provide(guardScope)),
    )
    await Effect.runPromise(guarded.register({ token: 't-guard', turnId: 9, agent: 'personal' }))
    const proxy = `http://turn:t-guard@127.0.0.1:${guarded.port}`
    expect(await statusVia(['-p', '-x', proxy, `http://127.0.0.1:${victimPort}/`])).toContain('403')
    expect(await statusVia(['-p', '-x', proxy, `http://localhost:${victimPort}/`])).toContain('403')
    expect(await statusVia(['-x', proxy, `http://127.0.0.1:${victimPort}/`])).toContain('403')
    await Bun.sleep(100)

    expect(accepted).toBe(0)
    expect(guardPorts.seen.filter((r) => r.result?.refusal === 'address').length).toBe(3)
    expect(guardPorts.seen).toContainEqual({
      entry: expect.objectContaining({ route: 'egress', host: '127.0.0.1', port: victimPort }),
      result: { outcome: 'refused', refusal: 'address' },
    })

    await Effect.runPromise(Scope.close(guardScope, Exit.void))
    victim.close()
  })

  test('範囲外の port の CONNECT は 400 になり、ゲートウェイは落ちずに次の要求に答える', async () => {
    await withGateway(undefined, async (gw) => {
      await gw.register('t-port')
      for (const target of ['example.invalid:70000', 'example.invalid:0'])
        expect(await rawVia(gw.port, connectHead(target, 't-port'))).toStartWith('HTTP/1.1 400')
      expect(await rawVia(gw.port, connectHead('example.invalid:443'))).toStartWith('HTTP/1.1 407')
    })
  })

  const ownIpv4 = Object.values(networkInterfaces())
    .flatMap((a) => a ?? [])
    .find((a) => a.family === 'IPv4' && !a.internal)?.address

  test.skipIf(!ownIpv4)(
    'ホスト自身のインターフェースの番地への CONNECT は 403 になる',
    async () => {
      await withGateway(undefined, async (gw) => {
        await gw.register('t-own')
        expect(await rawVia(gw.port, connectHead(`${ownIpv4}:9`, 't-own'))).toStartWith(
          'HTTP/1.1 403',
        )
      })
    },
  )

  const external = Object.values(networkInterfaces())
    .flatMap((a) => a ?? [])
    .filter((a) => !a.internal)
  const neighbourIpv4 = (() => {
    const a = external.find((x) => x.family === 'IPv4' && x.netmask === '255.255.255.0')
    if (!a) return undefined
    const parts = a.address.split('.')
    parts[3] = String(Number(parts[3]) === 77 ? 78 : 77)
    return parts.join('.')
  })()
  const neighbourIpv6 = (() => {
    const a = external.find(
      (x) => x.family === 'IPv6' && !x.address.startsWith('fe80') && x.cidr?.endsWith('/64'),
    )
    const groups = a?.address.split(':').slice(0, 4)
    return a && groups?.length === 4 && !groups.includes('') ? `${groups.join(':')}::1` : undefined
  })()

  test.skipIf(!neighbourIpv4)(
    'ホストと同じ IPv4 の網の別の番地への CONNECT は 403 になる',
    async () => {
      await withGateway(undefined, async (gw) => {
        await gw.register('t-lan4')
        expect(await rawVia(gw.port, connectHead(`${neighbourIpv4}:9`, 't-lan4'))).toStartWith(
          'HTTP/1.1 403',
        )
      })
    },
  )

  test.skipIf(!neighbourIpv6)(
    'ホストと同じ IPv6 の網の別の番地への CONNECT は 403 になる',
    async () => {
      await withGateway(undefined, async (gw) => {
        await gw.register('t-lan6')
        expect(await rawVia(gw.port, connectHead(`[${neighbourIpv6}]:9`, 't-lan6'))).toStartWith(
          'HTTP/1.1 403',
        )
      })
    },
  )

  test('DNS を引く間に取り消されると、繋がず upstream に接続が届かない', async () => {
    let accepted = 0
    const victim = createServer((s) => {
      accepted += 1
      s.destroy()
    }).listen(0, '127.0.0.1')
    await new Promise((r) => victim.once('listening', r))
    const a = victim.address()
    const victimPort = a !== null && typeof a === 'object' ? a.port : 0
    await withGateway(
      async () => {
        await Bun.sleep(200)
        return { host: '127.0.0.1', port: victimPort }
      },
      async (gw) => {
        await gw.register('t-race')
        const pending = rawVia(gw.port, connectHead('slow.test:9000', 't-race'))
        const plain = rawVia(
          gw.port,
          `GET http://slow.test/ HTTP/1.1\r\nHost: slow.test\r\nProxy-Authorization: Basic ${btoa('turn:t-race')}\r\n\r\n`,
        )
        await Bun.sleep(50)
        await gw.revoke('t-race')
        expect(await pending).toBe('')
        expect(await plain).toBe('')
        await Bun.sleep(300)
        expect(accepted).toBe(0)
      },
    )
    victim.close()
  })
})
