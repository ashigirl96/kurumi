import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureImage } from '@kurumi/agent/image'
import { openSandbox, removeSandbox, type Sandbox, type SandboxSpec } from '@kurumi/agent/sandbox'
import type { Credential, HostPortKey } from '@kurumi/connections/model'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { type CredentialGateway, startCredentialGateway } from '@kurumi/credential-gateway/gateway'

import { dockerLabel } from './run.ts'

const portOf = (server: Server) => {
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('not listening')
  return address.port
}

const enabled = process.env['KURUMI_DOCKER_CHECKS'] === '1' && process.platform === 'darwin'

const secret = 'real-secret-value'
let dir: string
let echo: Server
let gateway: CredentialGateway
let sandbox: Sandbox
let spec: SandboxSpec | undefined

beforeAll(async () => {
  if (!enabled) return
  dir = mkdtempSync(join(tmpdir(), 'kurumi-isolation-'))
  const [ca, image] = await Promise.all([ensureCa(join(dir, 'ca')), ensureImage()])
  echo = createServer((req, res) =>
    res.end(JSON.stringify({ authorization: req.headers.authorization })),
  )
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r))
  const token = crypto.randomUUID()
  gateway = await startCredentialGateway({
    ca,
    proxyToken: token,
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
    upstreams: {
      'api.example.test:443': `http://127.0.0.1:${portOf(echo)}`,
    },
  })
  const dirs = {
    configDir: join(dir, 'cfg'),
    workspaceDir: join(dir, 'work'),
    homeDir: join(dir, 'home'),
  }
  for (const d of Object.values(dirs)) mkdirSync(d)
  spec = {
    name: `kurumi-iso-${token.slice(0, 8)}`,
    label: dockerLabel(dir),
    image,
    user: `${process.getuid!()}:${process.getgid!()}`,
    ...dirs,
    caBundlePath: ca.bundlePath,
    gatewayPort: gateway.port,
    proxyToken: token,
  }
  sandbox = await openSandbox(spec)
}, 600_000)

afterAll(async () => {
  if (!enabled) return
  if (spec) await removeSandbox(spec)
  gateway?.stop()
  echo?.close()
  rmSync(dir, { recursive: true, force: true })
})

const sh = async (script: string) => {
  const child = sandbox.spawn(['sh', '-c', script])
  child.stdin.end()
  let out = ''
  child.stdout.on('data', (c: Buffer) => (out += c))
  const code = await new Promise<number | null>((r) => child.once('close', r))
  return { code, out: out.trim() }
}

test.skipIf(!enabled)(
  'コンテナから外の名前は引けず、プロキシを通さずには外へ出られない',
  async () => {
    expect((await sh('getent hosts example.com')).code).not.toBe(0)
    expect((await sh('curl -s -m 5 --noproxy "*" https://1.1.1.1/')).code).not.toBe(0)
  },
)

test.skipIf(!enabled)(
  'プロキシの資格情報が無いと 407、Connection に無い宛先は 403 で断られる',
  async () => {
    const noToken = await sh(
      'curl -s -o /dev/null -w "%{http_connect}" --proxy "http://${HTTPS_PROXY#*@}" https://api.example.test/',
    )
    expect(noToken.out).toBe('407')
    expect((await sh('curl -s -o /dev/null -w "%{http_connect}" https://example.com/')).out).toBe(
      '403',
    )
  },
)

test.skipIf(!enabled)(
  'Connection の宛先には、コンテナが持たない秘密を Credential Gateway が付ける',
  async () => {
    const r = await sh('curl -s -H "authorization: Bearer fake" https://api.example.test/x')
    expect(JSON.parse(r.out)).toEqual({ authorization: `Bearer ${secret}` })
    expect((await sh('env; cat /etc/kurumi/ca.pem')).out).not.toContain(secret)
  },
)

test.skipIf(!enabled)('ルートは書けず、作業場所は書ける', async () => {
  expect((await sh('touch /opt/x')).code).not.toBe(0)
  expect((await sh('touch /work/x /tmp/x')).code).toBe(0)
})
