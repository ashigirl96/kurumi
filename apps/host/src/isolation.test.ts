import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureImage, kurumiInstructionsDir, kurumiPlugin, readActions } from '@kurumi/agent/image'
import {
  createSandbox,
  dockerLabel,
  gatewaySocket,
  type Sandbox,
  type SandboxSpec,
  sessionLabel,
} from '@kurumi/agent/sandbox'
import { type Credential, type HostPortKey, templates } from '@kurumi/connections/model'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import {
  type CredentialGateway,
  type GatewayEvent,
  startCredentialGateway,
} from '@kurumi/credential-gateway/gateway'
import { Effect } from 'effect'

import { dockerSandboxLayer } from './agent-sandbox/docker.ts'
import { AgentSandbox } from './agent-sandbox/service.ts'
import { writeCodemodeFiles } from './codemode.ts'
import { codemodeDir, instructionsDir, projectsDir, workDir } from './home.ts'
import { kurumiPluginOperations } from './kurumi-plugin.ts'
import { startHost } from './testing/harness.ts'

const portOf = (server: Server) => {
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('not listening')
  return address.port
}

const enabled = process.env['KURUMI_DOCKER_CHECKS'] === '1'

const secret = 'real-secret-value'
const githubSecret = 'real-github-secret'
let dir: string
let echo: Server
let hostServer: Server
let hostServerHits = 0
let gateway: CredentialGateway
let sandbox: Sandbox
let spec: SandboxSpec | undefined
const sessionId = crypto.randomUUID()
const otherSessionId = crypto.randomUUID()
const events: GatewayEvent[] = []

beforeAll(async () => {
  if (!enabled) return
  dir = mkdtempSync(join(tmpdir(), 'kurumi-isolation-'))
  const [ca, image] = await Promise.all([
    ensureCa(join(dir, 'ca'), join(dir, 'tmp')),
    ensureImage(),
  ])
  hostServer = createServer((_, res) => {
    hostServerHits++
    res.end('reached')
  })
  await new Promise<void>((r) => hostServer.listen(0, '0.0.0.0', r))
  echo = createServer((req, res) => {
    res.end(JSON.stringify({ authorization: req.headers.authorization, url: req.url }))
  })
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r))
  const token = crypto.randomUUID()
  const gatewaySocketDir = join(dir, 'gateway')
  mkdirSync(gatewaySocketDir, { mode: 0o700 })
  gateway = await startCredentialGateway({
    ca,
    tmpDir: join(dir, 'tmp'),
    proxyToken: token,
    socketPath: gatewaySocket(gatewaySocketDir),
    log: (e) => events.push(e),
    deniedHosts: new Set(),
    credentials: new Map<HostPortKey, Credential>([
      [
        'api.example.test:443',
        {
          connection: 'example',
          attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
          secret,
        },
      ],
      [
        'api.github.com:443',
        {
          connection: 'github',
          attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
          secret: githubSecret,
        },
      ],
    ]),
    upstreams: {
      'api.example.test:443': `http://127.0.0.1:${portOf(echo)}`,
      'api.github.com:443': `http://127.0.0.1:${portOf(echo)}`,
    },
  })
  // Host と同じ置き場所。Run の記録は Session の下に置き、どこにも mount しない
  for (const sid of [sessionId, otherSessionId])
    mkdirSync(join(dir, 'sessions', sid, 'runs'), { recursive: true })
  writeFileSync(join(dir, 'sessions', otherSessionId, 'runs', 'marker-run.json'), '{}')
  mkdirSync(join(projectsDir(dir, otherSessionId), '-work'), { recursive: true })
  writeFileSync(
    join(projectsDir(dir, otherSessionId), '-work', 'other-session.jsonl'),
    'other conversation',
  )
  const dirs = {
    configDir: join(dir, 'cfg'),
    codemodeDir: codemodeDir(dir),
    instructionsDir: instructionsDir(dir),
    workDir: workDir(dir),
    projectsDir: projectsDir(dir, sessionId),
    homeDir: join(dir, 'home'),
  }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })
  cpSync(kurumiInstructionsDir, dirs.instructionsDir, { recursive: true })
  writeCodemodeFiles(
    dir,
    [
      {
        name: 'github',
        ...templates['github']!,
        enabled: true,
        plugin: { ...templates['github']!.plugin!, enabled: true },
      },
    ],
    await readActions(image),
  )
  spec = {
    name: `kurumi-iso-${token.slice(0, 8)}`,
    label: dockerLabel(dir),
    sessionLabel: sessionLabel(sessionId),
    image,
    user: `${process.getuid!()}:${process.getgid!()}`,
    ...dirs,
    caBundlePath: ca.bundlePath,
    gatewaySocketDir,
    proxyToken: token,
  }
  sandbox = createSandbox(spec)
}, 600_000)

afterAll(async () => {
  if (!enabled) return
  await sandbox?.remove()
  gateway?.stop()
  echo?.close()
  hostServer?.close()
  rmSync(dir, { recursive: true, force: true })
})

const commandStartedMark = 'kurumi-test-started'

const sh = async (script: string, box = sandbox) => {
  const child = box.spawn(['sh', '-c', `echo ${commandStartedMark}; ${script}`])
  child.stdin.end()
  let out = ''
  child.stdout.on('data', (c: Buffer) => (out += c))
  const code = await new Promise<number | null>((r) => child.once('close', r))
  const [first, ...rest] = out.split('\n')
  return first === commandStartedMark
    ? { code, out: rest.join('\n').trim(), started: true }
    : { code, out: out.trim(), started: false }
}

const outcome = (r: { code: number | null; started: boolean }) =>
  !r.started ? 'not started' : r.code === 0 ? 'succeeded' : 'failed'

test.skipIf(!enabled)(
  'コンテナから外の名前は引けず、プロキシを通さずには外へ出られない',
  async () => {
    expect(outcome(await sh('getent hosts example.com'))).toBe('failed')
    expect(outcome(await sh('curl -s -m 5 --noproxy "*" https://1.1.1.1/'))).toBe('failed')
  },
)

test.skipIf(!enabled)(
  'Agent Sandbox で上がっているネットワークのインターフェースは lo だけで、経路も無い',
  async () => {
    // 新しいネットワークの名前空間には、上がらず番地も無い tunl0 などの既定のトンネルが並ぶので、IFF_UP の立つものを数える
    const up = await sh(
      'for f in /sys/class/net/*/flags; do i=${f%/flags}; [ $(( $(cat $f) & 1 )) -ne 0 ] && echo ${i##*/}; done',
    )
    expect(up.out).toBe('lo')
    expect((await sh('tail -n +2 /proc/net/route')).out).toBe('')
  },
)

test.skipIf(!enabled)(
  'Credential Gateway のソケットが無い Agent Sandbox は、終了コード 69 で終わり、command を起こさない',
  async () => {
    const emptyDir = join(dir, 'no-gateway')
    mkdirSync(emptyDir)
    const lonely = { ...spec!, name: `${spec!.name}-lonely`, gatewaySocketDir: emptyDir }
    const lonelySandbox = createSandbox(lonely)
    try {
      expect(await sh('echo started', lonelySandbox)).toEqual({ code: 69, out: '', started: false })
      expect(lonelySandbox.setupFailure()).toContain('could not reach the Credential Gateway')
    } finally {
      await lonelySandbox.remove()
    }
  },
  60_000,
)

test.skipIf(!enabled)(
  'Connection に無い公開の宛先へ、HTTPS でも HTTP でも届く',
  async () => {
    for (const url of ['https://example.com/', 'http://example.com/'])
      expect((await sh(`curl -s -o /dev/null -w "%{http_code}" ${url}`)).out).toBe('200')
    expect(events).toContainEqual({ kind: 'tunneled', host: 'example.com', port: 443 })
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'sent', host: 'example.com', port: 80, status: 200 }),
    )
  },
  60_000,
)

const lanAddress = Object.values(networkInterfaces())
  .flatMap((a) => a ?? [])
  .find((a) => a.family === 'IPv4' && !a.internal)?.address

test.skipIf(!enabled)(
  'ホストの loopback と LAN で待ち受けたサーバー、host.docker.internal、メタデータの番地には、書き方を変えても届かない',
  async () => {
    const port = portOf(hostServer)
    const hosts = [
      '127.0.0.1',
      '[::1]',
      '[::ffff:127.0.0.1]',
      '2130706433',
      '0x7f.1',
      'localhost',
      'host.docker.internal',
      ...(lanAddress ? [lanAddress] : []),
    ]
    for (const host of hosts) {
      const plain = await sh(
        `curl -s -m 10 --noproxy '' -o /dev/null -w "%{http_code}" http://${host}:${port}/`,
      )
      expect([host, plain.out]).toEqual([host, '403'])
      const tunnel = await sh(
        `curl -s -m 10 --noproxy '' -p -o /dev/null -w "%{http_connect}" http://${host}:${port}/`,
      )
      expect([host, tunnel.out]).toEqual([host, '403'])
    }
    const metadata = await sh(
      `curl -s -m 10 --noproxy '' -o /dev/null -w "%{http_code}" http://169.254.169.254/latest/meta-data/`,
    )
    expect(metadata.out).toBe('403')
    expect(hostServerHits).toBe(0)
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'refused', host: 'host.docker.internal' }),
    )
  },
  120_000,
)

test.skipIf(!enabled)(
  'Connection の宛先には、コンテナが持たない秘密を Credential Gateway が付ける',
  async () => {
    const r = await sh('curl -s -H "authorization: Bearer fake" https://api.example.test/x')
    expect(JSON.parse(r.out)).toMatchObject({ authorization: `Bearer ${secret}` })
    expect((await sh('env; cat /etc/kurumi/ca.pem')).out).not.toContain(secret)
  },
)

test.skipIf(!enabled)(
  'Agent Sandbox は、capability をすべて落とし、権限を増やせず、ホストの uid で動き、ルートは書けず、/work と /tmp は書ける',
  async () => {
    const status = (await sh('cat /proc/self/status')).out
    expect(status).toMatch(/^CapEff:\s*0+$/m)
    expect(status).toMatch(/^CapBnd:\s*0+$/m)
    expect(status).toMatch(/^NoNewPrivs:\s*1$/m)
    expect((await sh('id -u')).out).toBe(String(process.getuid!()))
    // /opt は root の 755 なので --read-only を外しても書けない。誰でも書ける /var/tmp で確かめる
    expect(outcome(await sh('touch /var/tmp/x'))).toBe('failed')
    expect((await sh('touch /work/x /tmp/x')).code).toBe(0)
  },
)

test.skipIf(!enabled)(
  'Credential Gateway のソケットの置き場と CA の束には、Agent Sandbox から書けない',
  async () => {
    expect(outcome(await sh('touch /run/kurumi/x'))).toBe('failed')
    expect(outcome(await sh('echo x >> /etc/kurumi/ca.pem'))).toBe('failed')
    expect((await sh('test -S /run/kurumi/gateway.sock && test -r /etc/kurumi/ca.pem')).code).toBe(
      0,
    )
  },
)

test.skipIf(!enabled)(
  '会話記録の置き場の /cfg/projects だけが次の Run に残り、/cfg の残りと、ほかの Session の会話記録と Run の記録は見えない',
  async () => {
    const write = await sh(
      'mkdir -p /cfg/projects/-work && echo kept > /cfg/projects/-work/t.jsonl && echo hook > /cfg/settings.local.json',
    )
    expect(write.code).toBe(0)
    const next = { ...spec!, name: `${spec!.name}-next`, configDir: join(dir, 'cfg-next') }
    mkdirSync(next.configDir)
    const nextSandbox = createSandbox(next)
    try {
      expect((await sh('cat /cfg/projects/-work/t.jsonl', nextSandbox)).out).toBe('kept')
      expect((await sh('ls -A /cfg', nextSandbox)).out).toBe('projects')
      const found = await sh(
        'find / \\( -name other-session.jsonl -o -name marker-run.json \\) 2>/dev/null',
        nextSandbox,
      )
      expect(found.out).toBe('')
    } finally {
      await nextSandbox.remove()
    }
  },
  60_000,
)

test.skipIf(!enabled)(
  '/work に置いたリンクは、ほかの Session の会話記録に届かない',
  async () => {
    const other = join(projectsDir(dir, otherSessionId), '-work', 'other-session.jsonl')
    const r = await sh(
      `ln -s ${other} /work/abs-link && ln -s ../sessions/${otherSessionId}/projects/-work/other-session.jsonl /work/rel-link && cat /work/abs-link /work/rel-link`,
    )
    expect(outcome(r)).toBe('failed')
    expect(r.out).not.toContain('other conversation')
  },
  60_000,
)

test.skipIf(!enabled)(
  'Agent は mount の元の work/ と projects/ そのものを、Agent Sandbox の中から替えられない',
  async () => {
    for (const target of ['/work', '/cfg/projects']) {
      expect(outcome(await sh(`mv ${target} ${target}-moved`))).toBe('failed')
      expect(outcome(await sh(`rmdir ${target}`))).toBe('failed')
      expect((await sh(`echo still > ${target}/mounted`)).code).toBe(0)
    }
    for (const source of [spec!.workDir, spec!.projectsDir]) {
      expect(lstatSync(source).isDirectory()).toBe(true)
      expect(readFileSync(join(source, 'mounted'), 'utf8')).toBe('still\n')
    }
  },
  60_000,
)

const idsOf = async (...filters: string[]) =>
  (await docker('ps', '-aq', ...filters.flatMap((f) => ['--filter', f]))).out

const holdSandbox = (home: string, sid: string) => {
  const name = `${spec!.name}-${sid.slice(0, 8)}`
  const child = createSandbox({
    ...spec!,
    name,
    label: dockerLabel(home),
    sessionLabel: sessionLabel(sid),
  }).spawn(['sleep', '600'])
  return { name, closed: new Promise((r) => child.once('close', r)) }
}

test.skipIf(!enabled)(
  'Agent Sandbox は、残っている Session を leftovers が返し、clear(Session) はその Session のものだけを、clear() はこの Kurumi Home の全部を、消えたと確かめてから消す',
  async () => {
    const agentSandbox = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* AgentSandbox
      }).pipe(Effect.provide(dockerSandboxLayer(dir))),
    )
    const [a, b, c] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    const otherHome = join(dir, 'other-home')
    const held = [holdSandbox(dir, a), holdSandbox(dir, b), holdSandbox(otherHome, c)]
    try {
      await until(
        () => Effect.runPromise(agentSandbox.leftovers),
        (sessions) => sessions.includes(a) && sessions.includes(b),
      )
      expect((await Effect.runPromise(agentSandbox.leftovers)).toSorted()).toEqual(
        [a, b].toSorted(),
      )

      await Effect.runPromise(agentSandbox.clear(a))
      expect(await idsOf(`name=${held[0]!.name}`)).toBe('')
      expect(await Effect.runPromise(agentSandbox.leftovers)).toEqual([b])

      await Effect.runPromise(agentSandbox.clear())
      expect(await Effect.runPromise(agentSandbox.leftovers)).toEqual([])
      expect(await idsOf(`name=${held[1]!.name}`)).toBe('')
      expect(await idsOf(`name=${held[2]!.name}`)).not.toBe('')
    } finally {
      await docker('rm', '-f', ...held.map((h) => h.name))
      await Promise.all(held.map((h) => h.closed))
    }
  },
  60_000,
)

test.skipIf(!enabled)(
  'Plugin の Action は偽の上流に届き、上流には偽の値ではなく本物の秘密が届く',
  async () => {
    const r = await sh(
      `codemode exec 'return await github.issue.get({ owner: "o", repo: "r", issueNumber: 7 })'`,
    )
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out)).toEqual({
      authorization: `Bearer ${githubSecret}`,
      url: '/repos/o/r/issues/7',
    })
    expect((await sh('cat /.codemode/config.json')).out).not.toContain(githubSecret)
  },
  60_000,
)

test.skipIf(!enabled)(
  'エージェントが自分で書いた別の Plugin の設定でも、Run の Connection に無い宛先へは Credential を付けずに繋ぐだけである',
  async () => {
    const r = await sh(
      `mkdir -p /tmp/p/.codemode && cd /tmp/p && echo '{"connections":[{"name":"stripe","plugin":"stripe","config":{"secretKey":"sk_test_dummy"}}]}' > .codemode/config.json && codemode exec 'return await stripe.balance.get({})' 2>&1`,
    )
    expect(r.out).not.toContain('sk_test_dummy')
    expect(events).toContainEqual({ kind: 'tunneled', host: 'api.stripe.com', port: 443 })
    expect(events.some((e) => e.kind === 'sent' && e.host === 'api.stripe.com')).toBe(false)
  },
  60_000,
)

test.skipIf(!enabled)(
  'Plugin を持たない Connection の Plugin は読み込まれず、/work に Codemode の設定も案内も無い',
  async () => {
    const connected: { plugin: string }[] = JSON.parse(
      (await sh('codemode actions --connected --json')).out,
    )
    expect(new Set(connected.map((a) => a.plugin))).toEqual(new Set(['github']))
    expect(outcome(await sh('ls -d /work/.codemode /work/rules /work/.claude 2>&1'))).toBe('failed')
    expect((await sh('find /work -name "kurumi-actions.md" -o -name config.json')).out).toBe('')
  },
  60_000,
)

test.skipIf(!enabled)(
  'Kurumi Instructions と Host が作った Action の案内には書けず、案内の中身は読める',
  async () => {
    expect(outcome(await sh('echo x >> /etc/claude-code/CLAUDE.md'))).toBe('failed')
    expect(outcome(await sh('echo x >> /etc/claude-code/.claude/rules/kurumi-actions.md'))).toBe(
      'failed',
    )
    expect(outcome(await sh('echo x >> /.codemode/config.json'))).toBe('failed')
    expect(outcome(await sh('touch /etc/claude-code/.claude/rules/other.md'))).toBe('failed')
    expect((await sh('cat /etc/claude-code/.claude/rules/kurumi-actions.md')).out).toContain(
      'github.issue.get',
    )
    expect(outcome(await sh('ls /cfg/rules /cfg/settings.json 2>&1'))).toBe('failed')
  },
  60_000,
)

test.skipIf(!enabled)(
  'GET /api/actions は、本物のイメージから github と kurumi の Action を返す',
  async () => {
    const host = await startHost()
    try {
      const res = await fetch(`${host.url}/api/actions`, {
        headers: { authorization: `Bearer ${host.token}` },
      })
      const actions: { plugin: string; action: string }[] = JSON.parse(await res.text())
      expect(res.status).toBe(200)
      expect(actions).toHaveLength(37 + kurumiPluginOperations().length)
      expect(new Set(actions.map((a) => a.plugin))).toEqual(new Set(['github', kurumiPlugin]))
      expect(actions.map((a) => a.action)).toContain('issue.get')
      expect(actions.map((a) => a.action)).toContain('schedules.add')
    } finally {
      await host.stop()
    }
  },
  60_000,
)

test.skipIf(!enabled)(
  'イメージの kurumi Plugin は、実行時の Action の一覧がビルド時と同じで operations.json に沿い、Plugin のディレクトリは書き込めない',
  async () => {
    type Listed = { plugin: string; action: string; access: string; description: string }
    const kurumiOf = (json: string) => {
      const listed: Listed[] = JSON.parse(json)
      return listed.filter((a) => a.plugin === kurumiPlugin)
    }
    const runtime = kurumiOf((await sh('codemode actions --json')).out)
    const built = kurumiOf((await sh('cat /opt/kurumi/actions.json')).out)
    expect(runtime).toEqual(built)
    expect(
      runtime.map(({ action, access, description }) => ({ action, access, description })),
    ).toEqual(
      kurumiPluginOperations().map(({ action, access, description }) => ({
        action,
        access,
        description,
      })),
    )
    expect(outcome(await sh('touch "$HOME/.codemode/plugins/x"'))).toBe('failed')
    expect(outcome(await sh('echo x >> "$HOME/.codemode/plugins/kurumi/index.js"'))).toBe('failed')
    expect((await sh('touch "$HOME/other" && rm "$HOME/other"')).code).toBe(0)
  },
  60_000,
)

const holdingDocker = () => {
  const bin = mkdtempSync(join(tmpdir(), 'kurumi-holding-docker-'))
  writeFileSync(
    join(bin, 'docker'),
    `#!/usr/bin/env bun
const args = process.argv.slice(2)
if (args[0] === 'run' && args[1] === '-i')
  args.splice(args.findIndex((a) => a.startsWith('kurumi-agent:')) + 1, args.length, 'sleep', '600')
const child = Bun.spawn(['${Bun.which('docker')}', ...args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal))
process.exit(await child.exited)
`,
    { mode: 0o755 },
  )
  return { bin, remove: () => rmSync(bin, { recursive: true, force: true }) }
}

const docker = async (...args: string[]) => {
  const proc = Bun.spawn(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, out: out.trim(), err: err.trim() }
}

const until = async <A>(read: () => Promise<A>, done: (a: A) => boolean, ms = 60_000) => {
  for (const start = Date.now(); ; await Bun.sleep(200)) {
    const a = await read()
    if (done(a)) return a
    if (Date.now() - start > ms) throw new Error('timed out')
  }
}

const containerOf = async (runId: string) => {
  const name = `kurumi-${runId}`
  await until(
    () => docker('exec', name, 'true'),
    (r) => r.code === 0,
  )
  return name
}

const hostCall =
  (h: { readonly url: string; readonly token: string }) =>
  async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${h.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, json: text === '' ? undefined : JSON.parse(text) }
  }

const agentCurl = async (
  container: string,
  method: string,
  url: string,
  { body, headers = [] }: { body?: unknown; headers?: string[] } = {},
) => {
  const r = await docker(
    'exec',
    container,
    'curl',
    '-s',
    '-m',
    '20',
    '-X',
    method,
    ...[...headers, ...(body === undefined ? [] : ['content-type: application/json'])].flatMap(
      (h) => ['-H', h],
    ),
    ...(body === undefined ? [] : ['-d', JSON.stringify(body)]),
    '-w',
    '\n%{http_code}',
    url,
  )
  const lines = r.out.split('\n')
  const status = Number(lines.pop())
  const text = lines.join('\n')
  return {
    exit: r.code,
    status,
    text,
    json: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : undefined,
  }
}

const internal = (
  container: string,
  method: string,
  path: string,
  options?: Parameters<typeof agentCurl>[3],
) => agentCurl(container, method, `https://kurumi.internal${path}`, options)

const newSchedule = (name: string) => ({
  name,
  prompt: `${name} prompt`,
  rule: { kind: 'once', at: new Date(Date.now() + 365 * 24 * 3_600_000).toISOString() },
})

test.skipIf(!enabled)(
  '内部 API は、コンテナの中の curl からも、kurumi.internal で Schedule を操作して Remark を出せ、名札は上書きされ、Occurrence の Run は Schedule を書けず、ほかの操作には届かない',
  async () => {
    const holding = holdingDocker()
    const host = await startHost('http://localhost:5173', {
      PATH: `${holding.bin}:${process.env['PATH']}`,
    })
    const call = hostCall(host)
    try {
      expect(
        (await call('POST', '/api/connections', { template: 'anthropic', secret: 'sk-ant-oat-x' }))
          .status,
      ).toBe(201)
      const message = (await call('POST', '/api/messages', { text: 'hold' })).json
      const messageRun = await until(
        async () => (await call('GET', `/api/messages/${message.id}`)).json.status,
        (s) => s._tag === 'delivered',
      ).then((s) => s.runId)
      const messageAgent = await containerOf(messageRun)

      const forged = ['x-kurumi-run: forged']
      expect(
        (await internal(messageAgent, 'GET', '/api/schedules', { headers: forged })).status,
      ).toBe(200)
      expect(
        (
          await internal(messageAgent, 'GET', '/api/schedules', {
            headers: ['X-Kurumi-Run: forged'],
          })
        ).status,
      ).toBe(200)
      const added = await internal(messageAgent, 'POST', '/api/schedules', {
        body: newSchedule('from the agent'),
        headers: forged,
      })
      expect(added.status).toBe(201)
      const mine = (await call('GET', '/api/schedules')).json
      expect(mine).toEqual([added.json])
      const renamed = await internal(messageAgent, 'PATCH', `/api/schedules/${added.json.id}`, {
        body: { name: 'renamed by the agent' },
      })
      expect(renamed.status).toBe(200)
      expect((await call('GET', `/api/schedules/${added.json.id}`)).json.schedule).toEqual(
        renamed.json,
      )

      const connections = (await call('GET', '/api/connections')).json
      for (const [method, path, body] of [
        ['GET', '/api/connections'],
        ['POST', '/api/connections', { template: 'github', secret: 'github_pat_x' }],
        ['DELETE', '/api/connections/anthropic'],
        ['GET', '/api/sessions'],
        ['GET', '/api/runs'],
        ['POST', `/api/runs/${messageRun}/cancel`],
        ['GET', `/api/messages/${message.id}`],
        ['GET', '/api/status'],
      ] as const)
        expect([
          method,
          path,
          (await internal(messageAgent, method, path, body === undefined ? {} : { body })).status,
        ]).toEqual([method, path, 403])
      expect((await call('GET', '/api/connections')).json).toEqual(connections)
      expect(
        (
          await agentCurl(messageAgent, 'POST', 'http://kurumi.internal:443/api/schedules', {
            body: newSchedule('without a tag'),
            headers: forged,
          })
        ).status,
      ).toBe(403)
      expect(
        (await agentCurl(messageAgent, 'GET', 'http://kurumi.internal/api/schedules')).status,
      ).toBe(403)
      expect(
        (
          await docker(
            'exec',
            messageAgent,
            'curl',
            '-s',
            '-m',
            '5',
            '--noproxy',
            '*',
            'https://kurumi.internal/api/schedules',
          )
        ).code,
      ).not.toBe(0)
      expect((await call('GET', '/api/schedules')).json).toHaveLength(1)

      const remark = await internal(messageAgent, 'POST', '/api/messages', {
        body: { text: 'from the agent' },
        headers: forged,
      })
      expect(remark.status).toBe(201)
      expect(remark.json).toMatchObject({ _tag: 'remark', runId: messageRun })
      expect((await call('GET', `/api/sessions/${message.sessionId}`)).json.messages).toEqual([
        expect.objectContaining({ _tag: 'request', id: message.id }),
        remark.json,
      ])

      const source = (
        await call('POST', '/api/schedules', {
          name: 'morning check',
          prompt: 'summarize the inbox',
          rule: { kind: 'once', at: new Date(Date.now() + 3_000).toISOString() },
        })
      ).json
      const occurrenceRun = await until(
        async () =>
          (await call('GET', `/api/schedules/${source.id}`)).json.occurrences[0]?.outcome.run?.id,
        (id) => id !== undefined,
      )
      const occurrenceAgent = await containerOf(occurrenceRun)
      const before = (await call('GET', '/api/schedules')).json
      expect(before).toHaveLength(2)

      expect(
        (await internal(occurrenceAgent, 'GET', '/api/schedules', { headers: forged })).json,
      ).toEqual(before)
      expect(
        (await internal(occurrenceAgent, 'GET', `/api/schedules/${added.json.id}`)).status,
      ).toBe(200)
      const writes = async () =>
        [
          await internal(occurrenceAgent, 'POST', '/api/schedules', {
            body: newSchedule('from the occurrence'),
            headers: forged,
          }),
          await internal(occurrenceAgent, 'PATCH', `/api/schedules/${added.json.id}`, {
            body: { name: 'taken over' },
          }),
          await internal(occurrenceAgent, 'POST', `/api/schedules/${added.json.id}/pause`),
          await internal(occurrenceAgent, 'POST', `/api/schedules/${added.json.id}/resume`),
          await internal(occurrenceAgent, 'DELETE', `/api/schedules/${added.json.id}`),
        ].map((r) => r.status)
      expect(await writes()).toEqual([403, 403, 403, 403, 403])
      expect((await call('GET', '/api/schedules')).json).toEqual(before)
      const occurrenceRemark = await internal(occurrenceAgent, 'POST', '/api/messages', {
        body: { text: 'from the occurrence' },
      })
      expect(occurrenceRemark.json).toMatchObject({ _tag: 'remark', runId: occurrenceRun })
      expect(
        (await call('GET', `/api/runs/${occurrenceRun}`)).json.remarks.map(
          (r: { text: string }) => r.text,
        ),
      ).toEqual(['from the occurrence'])
      expect((await call('GET', `/api/runs/${messageRun}`)).json.remarks).toEqual([remark.json])

      expect((await call('DELETE', `/api/schedules/${source.id}`)).status).toBe(204)
      expect((await internal(occurrenceAgent, 'GET', `/api/schedules/${source.id}`)).status).toBe(
        404,
      )
      expect(await writes()).toEqual([403, 403, 403, 403, 403])
      expect((await call('GET', '/api/schedules')).json).toEqual([
        before.find((s: { id: string }) => s.id === added.json.id),
      ])
    } finally {
      await host.stop()
      holding.remove()
    }
    const left = await docker('ps', '-a', '-q', '--filter', `label=${dockerLabel(host.home)}`)
    expect(left.out).toBe('')
  },
  600_000,
)

const holdMessageRun = async (host: Awaited<ReturnType<typeof startHost>>) => {
  const call = hostCall(host)
  await call('POST', '/api/connections', { template: 'anthropic', secret: 'sk-ant-oat-x' })
  const message = (await call('POST', '/api/messages', { text: 'hold' })).json
  const runId: string = await until(
    async () => (await call('GET', `/api/messages/${message.id}`)).json.status,
    (s) => s._tag === 'delivered',
  ).then((s) => s.runId)
  const container = await containerOf(runId)
  const session: string = message.sessionId
  return { runId, session, container }
}

test.skipIf(!enabled)(
  'Host が始めた Run の Agent Sandbox は、Denied Host を断り、有効な Connection の Credential を付け、/work と /cfg/projects に Kurumi Home の work と Session の projects を重ねる',
  async () => {
    const holding = holdingDocker()
    const host = await startHost('http://localhost:5173', {
      PATH: `${holding.bin}:${process.env['PATH']}`,
    })
    try {
      writeFileSync(host.deniedHosts, 'example.com\n')
      const { runId, session, container } = await holdMessageRun(host)

      expect((await agentCurl(container, 'GET', 'https://example.com/')).exit).not.toBe(0)
      await agentCurl(container, 'GET', 'https://api.anthropic.com/v1/models')
      const runEvents = (await hostCall(host)('GET', `/api/runs/${runId}`)).json.events
      expect(runEvents).toContainEqual(
        expect.objectContaining({ kind: 'refused', host: 'example.com', reason: 'denied-host' }),
      )
      expect(runEvents).toContainEqual(
        expect.objectContaining({
          connection: 'anthropic',
          host: 'api.anthropic.com',
          path: '/v1/models',
        }),
      )

      expect(
        (
          await docker(
            'exec',
            container,
            'sh',
            '-c',
            'echo w > /work/from-agent && echo p > /cfg/projects/from-agent',
          )
        ).code,
      ).toBe(0)
      expect(readFileSync(join(workDir(host.home), 'from-agent'), 'utf8')).toBe('w\n')
      expect(readFileSync(join(projectsDir(host.home, session), 'from-agent'), 'utf8')).toBe('p\n')
    } finally {
      await host.stop()
      holding.remove()
    }
  },
  600_000,
)

test.skipIf(!enabled)(
  '落ちて残った Run の Agent Sandbox は、別の綴りの Kurumi Home で起こし直した Host が消し、ほかの Kurumi Home の Run は消さない',
  async () => {
    const holding = holdingDocker()
    const env = { PATH: `${holding.bin}:${process.env['PATH']}` }
    const crashed = await startHost('http://localhost:5173', env)
    const other = await startHost('http://localhost:5173', env)
    const link = `${crashed.home}-link`
    symlinkSync(crashed.home, link)
    let again: Awaited<ReturnType<typeof startHost>> | undefined
    const names: string[] = []
    try {
      const { runId: leftRun } = await holdMessageRun(crashed)
      const { runId: keptRun } = await holdMessageRun(other)
      names.push(`kurumi-${leftRun}`, `kurumi-${keptRun}`)
      await crashed.kill()
      expect(await idsOf(`name=kurumi-${leftRun}`)).not.toBe('')

      again = await startHost('http://localhost:5173', env, link)
      expect(await idsOf(`name=kurumi-${leftRun}`)).toBe('')
      expect(await idsOf(`name=kurumi-${keptRun}`)).not.toBe('')
    } finally {
      await again?.terminate()
      await other.stop()
      await docker('rm', '-f', ...names)
      rmSync(link, { force: true })
      rmSync(crashed.home, { recursive: true, force: true })
      holding.remove()
    }
  },
  600_000,
)

const agentAction = async (container: string, action: string, input: unknown = {}) => {
  const r = await docker(
    'exec',
    container,
    'codemode',
    'exec',
    `return await kurumi.${action}(${JSON.stringify(input)})`,
  )
  return {
    code: r.code,
    out: `${r.out}${r.err}`,
    json: r.code === 0 && r.out !== '' ? JSON.parse(r.out) : undefined,
  }
}

test.skipIf(!enabled)(
  'コンテナの中の codemode から kurumi Plugin で全 Schedule 操作ができ、Occurrence の Run は読めるだけで、書きは 403 で何も変えない',
  async () => {
    const holding = holdingDocker()
    const host = await startHost('http://localhost:5173', {
      PATH: `${holding.bin}:${process.env['PATH']}`,
    })
    const call = hostCall(host)
    try {
      await call('POST', '/api/connections', { template: 'anthropic', secret: 'sk-ant-oat-x' })
      const message = (await call('POST', '/api/messages', { text: 'hold' })).json
      const messageRun = await until(
        async () => (await call('GET', `/api/messages/${message.id}`)).json.status,
        (s) => s._tag === 'delivered',
      ).then((s) => s.runId)
      const agent = await containerOf(messageRun)

      const added = await agentAction(agent, 'schedules.add', newSchedule('via plugin'))
      expect(added.code).toBe(0)
      expect((await call('GET', '/api/schedules')).json).toEqual([added.json])
      const id: string = added.json.id
      expect((await agentAction(agent, 'schedules.list')).json).toEqual([added.json])
      expect((await agentAction(agent, 'schedules.get', { id })).json).toEqual(
        (await call('GET', `/api/schedules/${id}`)).json,
      )
      const renamed = await agentAction(agent, 'schedules.set', { id, name: 'renamed' })
      expect({ code: renamed.code, out: renamed.out }).toMatchObject({ code: 0 })
      expect(renamed.json.name).toBe('renamed')
      expect((await call('GET', `/api/schedules/${id}`)).json.schedule).toEqual(renamed.json)
      const paused = await agentAction(agent, 'schedules.pause', { id })
      expect((await call('GET', `/api/schedules/${id}`)).json.schedule).toEqual(paused.json)
      const resumed = await agentAction(agent, 'schedules.resume', { id })
      expect((await call('GET', `/api/schedules/${id}`)).json.schedule).toEqual(resumed.json)
      expect(paused.json).not.toEqual(resumed.json)
      const rejected = await agentAction(agent, 'schedules.add', {
        ...newSchedule('past'),
        rule: { kind: 'once', at: '2020-01-01T00:00:00+00:00' },
      })
      expect(rejected.code).not.toBe(0)
      expect(rejected.out).toContain('the once time is in the past')
      expect((await call('GET', '/api/schedules')).json).toHaveLength(1)

      const sent = (await call('GET', `/api/runs/${messageRun}`)).json.events.filter(
        (e: { kind: string; connection?: string }) => e.connection === 'kurumi.internal',
      )
      expect(sent.length).toBeGreaterThan(0)
      expect(
        JSON.stringify((await call('GET', `/api/runs/${messageRun}`)).json.events),
      ).not.toMatch(/[0-9a-f]{64}/)
      expect(sent.every((e: { kind: string }) => e.kind === 'sent')).toBe(true)

      const source = (
        await call('POST', '/api/schedules', {
          name: 'morning check',
          prompt: 'summarize the inbox',
          rule: { kind: 'once', at: new Date(Date.now() + 3_000).toISOString() },
        })
      ).json
      const occurrenceRun = await until(
        async () =>
          (await call('GET', `/api/schedules/${source.id}`)).json.occurrences[0]?.outcome.run?.id,
        (runId) => runId !== undefined,
      )
      const occurrenceAgent = await containerOf(occurrenceRun)
      const before = (await call('GET', '/api/schedules')).json
      expect((await agentAction(occurrenceAgent, 'schedules.list')).json).toEqual(before)
      expect((await agentAction(occurrenceAgent, 'schedules.get', { id })).code).toBe(0)
      for (const [action, input] of [
        ['schedules.add', newSchedule('from the occurrence')],
        ['schedules.set', { id, name: 'taken over' }],
        ['schedules.pause', { id }],
        ['schedules.resume', { id }],
        ['schedules.remove', { id }],
      ] as const) {
        const r = await agentAction(occurrenceAgent, action, input)
        expect([action, r.code === 0]).toEqual([action, false])
        expect(r.out).toContain('403')
        expect(r.out).toContain(`This Run may not call ${action}.`)
      }
      expect((await call('GET', '/api/schedules')).json).toEqual(before)

      expect((await agentAction(agent, 'schedules.remove', { id })).code).toBe(0)
      expect((await call('GET', `/api/schedules/${id}`)).status).toBe(404)
    } finally {
      await host.stop()
      holding.remove()
    }
    const left = await docker('ps', '-a', '-q', '--filter', `label=${dockerLabel(host.home)}`)
    expect(left.out).toBe('')
  },
  600_000,
)
