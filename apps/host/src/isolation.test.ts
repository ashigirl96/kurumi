import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureImage, kurumiInstructionsDir, kurumiPlugin, readActions } from '@kurumi/agent/image'
import {
  agentLabel,
  createSandbox,
  dockerLabel,
  gatewaySocket,
  type Sandbox,
  type SandboxSpec,
  sessionLabel,
  transcriptDirName,
} from '@kurumi/agent/sandbox'
import { type Credential, type HostPortKey, templates } from '@kurumi/connections/model'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import {
  type CredentialGateway,
  type GatewayEvent,
  startCredentialGateway,
} from '@kurumi/credential-gateway/gateway'
import { Effect, Exit, Scope } from 'effect'

import { dockerSandboxLayer } from './agent-sandbox/docker.ts'
import { AgentSandbox } from './agent-sandbox/service.ts'
import type { ShellGatewayEvent } from './agent-sandbox/shell-log.ts'
import { actionGuideOf, codemodeConfigOf, writeCodemodeDir } from './codemode.ts'
import {
  agentHomeDir,
  instructionsDir,
  prepareActionGuideMount,
  prepareAgentHome,
  projectsDir,
  sessionWorkspaceDir,
} from './home.ts'
import { kurumiPluginOperations } from './kurumi-plugin.ts'
import { hostClient } from './testing/client.ts'
import { defaultAgentHome } from './testing/default-agent.ts'
import { startHost } from './testing/harness.ts'

const portOf = (server: Server) => {
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('not listening')
  return address.port
}

const enabled = process.env['KURUMI_DOCKER_CHECKS'] === '1'

const agentId = '22222222-2222-4222-8222-222222222222'
const otherAgentId = '33333333-3333-4333-8333-333333333333'
const otherAgentSessionId = crypto.randomUUID()

const secret = 'real-secret-value'
const githubSecret = 'real-github-secret'
let dir: string
let echo: Server
let hostServer: Server
let hostServerHits = 0
let gateway: CredentialGateway
let sandbox: Sandbox
type RunSpec = Extract<SandboxSpec, { readonly kind: 'run' }>
let spec: RunSpec | undefined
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
  for (const sid of [sessionId, otherSessionId]) {
    prepareAgentHome(dir, agentId, sid)
    mkdirSync(join(dir, 'sessions', sid, 'runs'), { recursive: true })
  }
  prepareAgentHome(dir, otherAgentId, otherAgentSessionId)
  writeFileSync(join(dir, 'sessions', otherSessionId, 'runs', 'marker-run.json'), '{}')
  writeFileSync(join(dir, 'kurumi.db'), 'database')
  writeFileSync(join(sessionWorkspaceDir(dir, otherSessionId), 'other-workspace.txt'), 'other')
  mkdirSync(join(projectsDir(dir, otherSessionId), transcriptDirName), { recursive: true })
  writeFileSync(
    join(projectsDir(dir, otherSessionId), transcriptDirName, 'other-session.jsonl'),
    'other conversation',
  )
  const dirs = {
    configDir: join(dir, 'cfg'),
    codemodeDir: join(dir, 'run-codemode'),
    actionGuide: join(dir, 'kurumi-actions.md'),
    instructionsDir: instructionsDir(dir),
    agentHomeDir: agentHomeDir(dir, agentId),
    sessionWorkspaceDir: sessionWorkspaceDir(dir, sessionId),
    projectsDir: projectsDir(dir, sessionId),
  }
  for (const d of Object.values(dirs)) if (d !== dirs.actionGuide) mkdirSync(d, { recursive: true })
  cpSync(kurumiInstructionsDir, dirs.instructionsDir, { recursive: true })
  prepareActionGuideMount(dirs.instructionsDir)
  const grants = [
    {
      connection: 'github',
      destinations: templates['github']!.destinations,
      plugin: { ...templates['github']!.plugin!, enabled: true },
    },
  ]
  writeCodemodeDir(dirs.codemodeDir, codemodeConfigOf(grants))
  writeFileSync(dirs.actionGuide, actionGuideOf(grants, await readActions(image)))
  spec = {
    kind: 'run',
    name: `kurumi-iso-${token.slice(0, 8)}`,
    label: dockerLabel(dir),
    agentLabel: agentLabel(agentId),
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

const freshSandbox = (suffix: string, changes: Partial<RunSpec> = {}) =>
  createSandbox({
    ...spec!,
    name: `${spec!.name}-${suffix}`,
    configDir: join(dir, `cfg-${suffix}`),
    ...changes,
  })

const withFreshSandbox = async <A>(
  suffix: string,
  use: (box: Sandbox) => Promise<A>,
  changes?: Partial<RunSpec>,
) => {
  const box = freshSandbox(suffix, changes)
  try {
    return await use(box)
  } finally {
    await box.remove()
  }
}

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
  'Agent Sandbox は、capability をすべて落とし、権限を増やせず、ホストの uid で動き、ルートは書けず、~/workspace と ~/session と /tmp は書ける',
  async () => {
    const status = (await sh('cat /proc/self/status')).out
    expect(status).toMatch(/^CapEff:\s*0+$/m)
    expect(status).toMatch(/^CapBnd:\s*0+$/m)
    expect(status).toMatch(/^NoNewPrivs:\s*1$/m)
    expect((await sh('id -u')).out).toBe(String(process.getuid!()))
    // /opt は root の 755 なので --read-only を外しても書けない。誰でも書ける /var/tmp で確かめる
    expect(outcome(await sh('touch /var/tmp/x'))).toBe('failed')
    expect((await sh('touch ~/workspace/x ~/session/x /tmp/x')).code).toBe(0)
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
  '会話記録の置き場の /cfg/projects だけが次の Run に残り、/cfg の残りは Agent Home への 3 つのリンクのほか新しく、Agent Home の外の Kurumi Home の中身は見えない',
  async () => {
    const write = await sh(
      `mkdir -p /cfg/projects/${transcriptDirName} && echo kept > /cfg/projects/${transcriptDirName}/t.jsonl && echo hook > /cfg/settings.local.json`,
    )
    expect(write.code).toBe(0)
    await withFreshSandbox('next', async (next) => {
      expect((await sh(`cat /cfg/projects/${transcriptDirName}/t.jsonl`, next)).out).toBe('kept')
      expect((await sh('ls -A /cfg', next)).out).toBe('agents\nprojects\nsettings.json\nskills')
      const found = await sh(
        'find / \\( -name other-session.jsonl -o -name marker-run.json -o -name other-workspace.txt -o -name kurumi.db -o -name ca.key \\) 2>/dev/null',
        next,
      )
      expect(found.out).toBe('')
    })
  },
  60_000,
)

test.skipIf(!enabled)(
  'HOME は Agent Home で、cwd は ~/workspace である',
  async () => {
    expect((await sh('echo $HOME; pwd')).out).toBe('/home/kurumi\n/home/kurumi/workspace')
  },
  60_000,
)

test.skipIf(!enabled)(
  'npm -g と pip install --user は Credential Gateway を通して入り、同じ Agent Home の新しい Agent Sandbox で使える',
  async () => {
    expect((await sh('npm i -g json@11.0.0')).code).toBe(0)
    expect((await sh('pip install --user six==1.17.0')).code).toBe(0)
    await withFreshSandbox('installed', async (next) => {
      expect(await sh('json --version', next)).toMatchObject({ code: 0 })
      expect(await sh('python3 -c "import six"', next)).toMatchObject({ code: 0 })
    })
  },
  120_000,
)

test.skipIf(!enabled)(
  '~/.local/bin に置いたコマンドは、同じ Agent Home の新しい Agent Sandbox で名前だけで呼べ、イメージの claude と bun は隠さない',
  async () => {
    const put = await sh(
      "mkdir -p ~/.local/bin && printf '#!/bin/sh\\necho persisted\\n' > ~/.local/bin/kurumi-tool && chmod +x ~/.local/bin/kurumi-tool && for c in claude bun; do cp ~/.local/bin/kurumi-tool ~/.local/bin/$c; done",
    )
    expect(put.code).toBe(0)
    await withFreshSandbox('tool', async (next) => {
      expect(await sh('kurumi-tool', next)).toMatchObject({ code: 0, out: 'persisted' })
      expect((await sh('command -v claude bun', next)).out).not.toContain('/home/kurumi')
    })
  },
  60_000,
)

test.skipIf(!enabled)(
  '~/session に書いたファイルは、その Session の Session Workspace に入り、同時に動くほかの Session の Agent Sandbox からは見えない',
  async () => {
    const other = (suffix: string) =>
      freshSandbox(suffix, {
        sessionLabel: sessionLabel(otherSessionId),
        sessionWorkspaceDir: sessionWorkspaceDir(dir, otherSessionId),
        projectsDir: projectsDir(dir, otherSessionId),
      })
    const otherBox = other('other')
    try {
      const [mine, theirs] = await Promise.all([
        sh('echo a > ~/session/a.txt; sleep 3; ls ~/session', sandbox),
        sh('echo b > ~/session/b.txt; sleep 3; ls ~/session', otherBox),
      ])
      expect(mine.out.split('\n')).toContain('a.txt')
      expect(mine.out.split('\n')).not.toContain('b.txt')
      expect(theirs.out.split('\n')).toContain('b.txt')
      expect(theirs.out.split('\n')).not.toContain('a.txt')
    } finally {
      await otherBox.remove()
    }
    expect(readFileSync(join(sessionWorkspaceDir(dir, sessionId), 'a.txt'), 'utf8')).toBe('a\n')
    expect(readFileSync(join(sessionWorkspaceDir(dir, otherSessionId), 'b.txt'), 'utf8')).toBe(
      'b\n',
    )
    expect(outcome(await sh('ls ~/workspace/a.txt ~/workspace/b.txt'))).toBe('failed')
  },
  60_000,
)

test.skipIf(!enabled)(
  '~/workspace は同じ Agent のどの Session の Agent Sandbox からも見え、/tmp は次の Agent Sandbox では空である',
  async () => {
    expect((await sh('echo shared > ~/workspace/shared.txt; touch /tmp/leftover')).code).toBe(0)
    await withFreshSandbox(
      'tmp',
      async (next) => {
        expect((await sh('cat ~/workspace/shared.txt', next)).out).toBe('shared')
        expect((await sh('ls -A /tmp', next)).out).toBe('')
      },
      {
        sessionLabel: sessionLabel(otherSessionId),
        sessionWorkspaceDir: sessionWorkspaceDir(dir, otherSessionId),
        projectsDir: projectsDir(dir, otherSessionId),
      },
    )
  },
  60_000,
)

const otherAgentBox = (suffix: string) =>
  freshSandbox(suffix, {
    agentLabel: agentLabel(otherAgentId),
    agentHomeDir: agentHomeDir(dir, otherAgentId),
    sessionLabel: sessionLabel(otherAgentSessionId),
    sessionWorkspaceDir: sessionWorkspaceDir(dir, otherAgentSessionId),
    projectsDir: projectsDir(dir, otherAgentSessionId),
  })

const findFile = (name: string) =>
  `find / -path /proc -prune -o -path /sys -prune -o -name ${name} -print 2>/dev/null`

test.skipIf(!enabled)(
  '別の Agent の Agent Sandbox からは、Agent Home の中の ~/workspace・User Instructions・Skill のどれも見えず、互いに書いたものも届かない',
  async () => {
    const claude = join(agentHomeDir(dir, agentId), '.claude')
    mkdirSync(join(claude, 'skills', 'private-skill'), { recursive: true })
    writeFileSync(join(claude, 'skills', 'private-skill', 'SKILL.md'), 'a skill')
    writeFileSync(join(agentHomeDir(dir, agentId), 'CLAUDE.md'), 'a instructions')
    expect((await sh('echo a > ~/workspace/a-only.txt')).code).toBe(0)
    const otherBox = otherAgentBox('agent-b')
    try {
      expect((await sh('echo b > ~/workspace/b-only.txt', otherBox)).code).toBe(0)
      for (const name of ['a-only.txt', 'private-skill'])
        expect([name, (await sh(findFile(name), otherBox)).out]).toEqual([name, ''])
      expect((await sh(findFile('CLAUDE.md'))).out).toContain('/home/kurumi/CLAUDE.md')
      expect((await sh('cat ~/CLAUDE.md', otherBox)).out).not.toContain('a instructions')
      expect((await sh(findFile('b-only.txt'))).out).toBe('')
      expect((await sh('cat /cfg/skills/private-skill/SKILL.md', otherBox)).code).not.toBe(0)
    } finally {
      await otherBox.remove()
    }
    expect(
      readFileSync(join(agentHomeDir(dir, otherAgentId), 'workspace', 'b-only.txt'), 'utf8'),
    ).toBe('b\n')
  },
  60_000,
)

test.skipIf(!enabled)(
  '/cfg の settings.json・skills・agents は Agent Home の .claude に解決し、置き換えで保存しても、Agent Sandbox から書いても、正本は 1 つである',
  async () => {
    const claude = join(agentHomeDir(dir, agentId), '.claude')
    mkdirSync(join(claude, 'skills', 'greet'), { recursive: true })
    mkdirSync(join(claude, 'agents'), { recursive: true })
    writeFileSync(join(claude, 'settings.json'), '{"from":"host"}')
    writeFileSync(join(claude, 'skills', 'greet', 'SKILL.md'), 'skill body')
    writeFileSync(join(claude, 'agents', 'helper.md'), 'agent body')
    expect(
      (await sh('cat /cfg/settings.json /cfg/skills/greet/SKILL.md /cfg/agents/helper.md')).out,
    ).toBe('{"from":"host"}skill bodyagent body')

    writeFileSync(join(claude, 'settings.json.tmp'), '{"from":"replaced"}')
    renameSync(join(claude, 'settings.json.tmp'), join(claude, 'settings.json'))
    expect((await sh('cat /cfg/settings.json')).out).toBe('{"from":"replaced"}')

    expect((await sh('echo \'{"from":"agent"}\' > /cfg/settings.json')).code).toBe(0)
    expect(readFileSync(join(claude, 'settings.json'), 'utf8')).toBe('{"from":"agent"}\n')
    expect((await sh('readlink /cfg/settings.json /cfg/skills /cfg/agents')).out).toBe(
      '/home/kurumi/.claude/settings.json\n/home/kurumi/.claude/skills\n/home/kurumi/.claude/agents',
    )
  },
  60_000,
)

test.skipIf(!enabled)(
  '~/workspace に置いたリンクは、ほかの Session の会話記録に届かない',
  async () => {
    const other = join(projectsDir(dir, otherSessionId), transcriptDirName, 'other-session.jsonl')
    const r = await sh(
      `ln -s ${other} ~/workspace/abs-link && ln -s ../../sessions/${otherSessionId}/projects/${transcriptDirName}/other-session.jsonl ~/workspace/rel-link && cat ~/workspace/abs-link ~/workspace/rel-link`,
    )
    expect(outcome(r)).toBe('failed')
    expect(r.out).not.toContain('other conversation')
  },
  60_000,
)

test.skipIf(!enabled)(
  'Agent は mount の元の Agent Home と Session Workspace と projects/ そのものを、Agent Sandbox の中から替えられない',
  async () => {
    for (const target of ['/home/kurumi', '/home/kurumi/session', '/cfg/projects']) {
      expect(outcome(await sh(`mv ${target} ${target}-moved`))).toBe('failed')
      expect(outcome(await sh(`rmdir ${target}`))).toBe('failed')
      expect((await sh(`echo still > ${target}/mounted`)).code).toBe(0)
    }
    for (const source of [spec!.agentHomeDir, spec!.sessionWorkspaceDir, spec!.projectsDir]) {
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
    expect((await sh('cat ~/.codemode/config.json')).out).not.toContain(githubSecret)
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
  'Plugin を持たない Connection の Plugin は読み込まれず、HOME の外の cwd からも同じ Plugin が見え、~/workspace に Codemode の設定も案内も無い',
  async () => {
    for (const cwd of ['~/workspace', '/tmp']) {
      const connected: { plugin: string }[] = JSON.parse(
        (await sh(`cd ${cwd} && codemode actions --connected --json`)).out,
      )
      expect([cwd, new Set(connected.map((a) => a.plugin))]).toEqual([cwd, new Set(['github'])])
    }
    expect(
      outcome(await sh('ls -d ~/workspace/.codemode ~/workspace/rules ~/workspace/.claude 2>&1')),
    ).toBe('failed')
    expect((await sh('find ~/workspace -name "kurumi-actions.md" -o -name config.json')).out).toBe(
      '',
    )
  },
  60_000,
)

test.skipIf(!enabled)(
  'Kurumi Instructions と Host が作った Action の案内には書けず、案内の中身は読める',
  async () => {
    expect((await sh('cat /etc/claude-code/CLAUDE.md')).code).toBe(0)
    expect(outcome(await sh('echo x >> /etc/claude-code/CLAUDE.md'))).toBe('failed')
    expect(outcome(await sh('echo x >> /etc/claude-code/.claude/rules/kurumi-actions.md'))).toBe(
      'failed',
    )
    expect(outcome(await sh('echo x >> ~/.codemode/config.json'))).toBe('failed')
    expect(outcome(await sh('echo x >> /.codemode/config.json'))).toBe('failed')
    expect(outcome(await sh('touch /etc/claude-code/.claude/rules/other.md'))).toBe('failed')
    expect((await sh('cat /etc/claude-code/.claude/rules/kurumi-actions.md')).out).toContain(
      'github.issue.get',
    )
    expect(outcome(await sh('ls /cfg/rules 2>&1'))).toBe('failed')
  },
  60_000,
)

test.skipIf(!enabled)(
  'GET /api/actions は、本物のイメージから kurumi と、github の Connection を足した後は github の Action も返す',
  async () => {
    const host = await startHost()
    try {
      const list = async () => {
        const res = await fetch(`${host.url}/api/actions`, {
          headers: { authorization: `Bearer ${host.token}` },
        })
        expect(res.status).toBe(200)
        const listed: { plugin: string; action: string }[] = JSON.parse(await res.text())
        return listed
      }
      expect(new Set((await list()).map((a) => a.plugin))).toEqual(new Set([kurumiPlugin]))
      await hostClient(host).ok((c) =>
        c.connections.add({ payload: { template: 'github', secret: 'github_pat_x' } }),
      )
      await hostClient(host).ok((c) => c.grants.add({ payload: { connection: 'github' } }))
      const actions = await list()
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
      expect((await call('POST', '/api/grants', { connection: 'anthropic' })).status).toBe(201)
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
        ['GET', '/api/grants'],
        ['POST', '/api/grants', { connection: 'github' }],
        ['DELETE', '/api/grants/anthropic'],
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
  await call('POST', '/api/grants', { connection: 'anthropic' })
  const message = (await call('POST', '/api/messages', { text: 'hold' })).json
  const runId: string = await until(
    async () => (await call('GET', `/api/messages/${message.id}`)).json.status,
    (s) => s._tag === 'delivered',
  ).then((s) => s.runId)
  const container = await containerOf(runId)
  const session: string = message.sessionId
  return { runId, session, container }
}

const holdAgentRun = async (host: Awaited<ReturnType<typeof startHost>>, agent?: string) => {
  const call = hostCall(host)
  const message = (
    await call('POST', '/api/messages', { text: 'hold', ...(agent === undefined ? {} : { agent }) })
  ).json
  const runId: string = await until(
    async () => (await call('GET', `/api/messages/${message.id}`)).json.status,
    (s) => s._tag === 'delivered',
  ).then((s) => s.runId)
  return { runId, container: await containerOf(runId) }
}

test.skipIf(!enabled)(
  'Agent A の Run の Agent Sandbox から B の Agent Home は見えず、B の Grant の宛先に Credential は付かず、Internal API は名札の Agent の Schedule だけを見せる',
  async () => {
    const holding = holdingDocker()
    const host = await startHost('http://localhost:5173', {
      PATH: `${holding.bin}:${process.env['PATH']}`,
    })
    const call = hostCall(host)
    try {
      await call('POST', '/api/connections', { template: 'anthropic', secret: 'sk-ant-oat-x' })
      await call('POST', '/api/connections', { template: 'github', secret: 'github_pat_of-b' })
      expect((await call('POST', '/api/agents', { name: 'b' })).status).toBe(201)
      await call('POST', '/api/grants', { connection: 'anthropic' })
      await call('POST', '/api/grants', { connection: 'anthropic', agent: 'b' })
      await call('POST', '/api/grants', { connection: 'github', agent: 'b' })
      const a = await holdAgentRun(host)
      const b = await holdAgentRun(host, 'b')

      const db = new Database(join(host.home, 'kurumi.db'), { readonly: true })
      const bId = db.query<{ id: string }, []>("select id from agents where name = 'b'").get()!.id
      db.close()
      writeFileSync(join(agentHomeDir(host.home, bId), 'b-marker'), 'b home')
      const hunt = (container: string) =>
        docker(
          'exec',
          container,
          'sh',
          '-c',
          'find / -path /proc -prune -o -name b-marker -print 2>/dev/null',
        ).then((r) => r.out)
      expect(await hunt(b.container)).toContain('b-marker')
      expect(await hunt(a.container)).toBe('')

      for (const container of [a.container, b.container])
        await agentCurl(container, 'GET', 'https://api.github.com/')
      const eventsOf = async (runId: string): Promise<unknown[]> =>
        (await call('GET', `/api/runs/${runId}`)).json.events
      expect(await eventsOf(a.runId)).not.toContainEqual(
        expect.objectContaining({ connection: 'github' }),
      )
      expect(await eventsOf(a.runId)).toContainEqual(
        expect.objectContaining({ kind: 'tunneled', host: 'api.github.com' }),
      )
      expect(await eventsOf(b.runId)).toContainEqual(
        expect.objectContaining({ kind: 'sent', connection: 'github', host: 'api.github.com' }),
      )

      const fromB = await internal(b.container, 'POST', '/api/schedules', {
        body: newSchedule('b schedule'),
      })
      expect(fromB.status).toBe(201)
      expect((await internal(a.container, 'GET', '/api/schedules')).json).toEqual([])
      expect((await internal(b.container, 'GET', '/api/schedules')).json).toHaveLength(1)
      for (const [method, path] of [
        ['GET', `/api/schedules/${fromB.json.id}`],
        ['POST', `/api/schedules/${fromB.json.id}/pause`],
        ['DELETE', `/api/schedules/${fromB.json.id}`],
      ] as const)
        expect([method, (await internal(a.container, method, path)).status]).toEqual([method, 404])
      expect((await call('GET', '/api/schedules')).json).toHaveLength(1)
    } finally {
      await host.stop()
      holding.remove()
    }
  },
  600_000,
)

test.skipIf(!enabled)(
  'Host が始めた Run の Agent Sandbox は、Denied Host を断り、有効な Connection の Credential を付け、~/workspace と ~/session と /cfg/projects に Kurumi Home の agent/workspace と Session の workspace と projects を重ねる',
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
            'echo w > ~/workspace/from-agent && echo s > ~/session/from-agent && echo p > /cfg/projects/from-agent',
          )
        ).code,
      ).toBe(0)
      expect(
        readFileSync(join(defaultAgentHome(host.home), 'workspace', 'from-agent'), 'utf8'),
      ).toBe('w\n')
      expect(
        readFileSync(join(sessionWorkspaceDir(host.home, session), 'from-agent'), 'utf8'),
      ).toBe('s\n')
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
      await call('POST', '/api/grants', { connection: 'anthropic' })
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

/** bash は command を走らせる前に、この bracketed paste を切る印を出す */
const executed = (raw: string) =>
  raw.slice(raw.lastIndexOf('\u001b[?2004l\r') + '\u001b[?2004l\r'.length)

const startShellBox = (suffix: string, withSession: boolean) => {
  const box = createSandbox({
    kind: 'shell',
    name: `${spec!.name}-shell-${suffix}`,
    label: spec!.label,
    agentLabel: spec!.agentLabel,
    image: spec!.image,
    user: spec!.user,
    codemodeDir: spec!.codemodeDir,
    actionGuide: undefined,
    instructionsDir: spec!.instructionsDir,
    agentHomeDir: spec!.agentHomeDir,
    sessionWorkspaceDir: withSession ? spec!.sessionWorkspaceDir : undefined,
    caBundlePath: spec!.caBundlePath,
    gatewaySocketDir: spec!.gatewaySocketDir,
    proxyToken: spec!.proxyToken,
  })
  let output = ''
  const child = box.spawnShell(
    { columns: 100, rows: 30 },
    (b) => (output += new TextDecoder().decode(b)),
  )
  const run = async (script: string) => {
    const mark = crypto.randomUUID().slice(0, 8)
    const before = output.length
    child.terminal.write(`${script}; echo "end-${mark}:$?"\r`)
    await until(
      async () => output.slice(before),
      (o) => new RegExp(`end-${mark}:\\d+`).test(o),
    )
    return executed(output.slice(before))
  }
  return { box, child, run, output: () => output }
}

const withShellBox = async <A>(
  suffix: string,
  withSession: boolean,
  use: (s: ReturnType<typeof startShellBox>) => Promise<A>,
) => {
  const s = startShellBox(suffix, withSession)
  try {
    return await use(s)
  } finally {
    await s.box.remove()
    await s.child.exited
  }
}

test.skipIf(!enabled)(
  'Shell の Agent Sandbox は、疑似端末が付き、Run と同じ HOME と cwd を持ち、会話記録・Claude Code の設定・kurumi Plugin は見えない',
  async () => {
    await withShellBox('env', false, async (s) => {
      const r = await s.run(
        '[ -t 0 ] && [ -t 1 ] && echo tty-ok; echo "home=$HOME cwd=$PWD hist=$HISTFILE"; ls -d /cfg ~/.codemode/plugins/kurumi 2>&1; find /home /tmp -name other-session.jsonl 2>&1',
      )
      expect(r).toContain('tty-ok')
      expect(r).toContain('home=/home/kurumi cwd=/home/kurumi/workspace hist=/tmp/.bash_history')
      expect(r).toContain("ls: cannot access '/cfg'")
      expect(r).toContain("ls: cannot access '/home/kurumi/.codemode/plugins/kurumi'")
      expect(r).not.toContain('other-session.jsonl')
    })
  },
  120_000,
)

test.skipIf(!enabled)(
  'Shell は Session を指定したときだけ、その Session Workspace を ~/session に見せる',
  async () => {
    writeFileSync(join(sessionWorkspaceDir(dir, sessionId), 'mine.txt'), 'this session')
    await withShellBox('with-session', true, async (s) => {
      expect(await s.run('cat ~/session/mine.txt; ls ~/session')).toContain('this session')
    })
    await withShellBox('no-session', false, async (s) => {
      const r = await s.run('ls -A ~/session | wc -l; ls ~/session/mine.txt 2>&1')
      expect(r).toStartWith('0\r\n')
      expect(r).not.toContain('this session')
    })
  },
  120_000,
)

test.skipIf(!enabled)(
  'Shell でも、Connection の宛先には Credential Gateway が秘密を付け、Internal Address とメタデータの番地は断られる',
  async () => {
    await withShellBox('gateway', false, async (s) => {
      const hits = hostServerHits
      const r = await s.run(
        `curl -s -H "authorization: Bearer fake" https://api.example.test/x; echo; curl -s -m 10 -o /dev/null -w "internal=%{http_code}\\n" http://host.docker.internal:${portOf(hostServer)}/; curl -s -m 10 -o /dev/null -w "metadata=%{http_code}\\n" http://169.254.169.254/latest/meta-data/`,
      )
      expect(r).toContain(`"authorization":"Bearer ${secret}"`)
      expect(r).toContain('internal=403')
      expect(r).toContain('metadata=403')
      expect(hostServerHits).toBe(hits)
      expect(await s.run('env; cat /etc/kurumi/ca.pem')).not.toContain(secret)
    })
  },
  120_000,
)

test.skipIf(!enabled)(
  'Shell の bash の履歴は Agent Home に残らず、Agent Home に入れたファイルは残り、Host の利用者が読み書きできる',
  async () => {
    const kept = join(agentHomeDir(dir, agentId), 'kept-by-shell')
    await withShellBox('history', false, async (s) => {
      await s.run(
        'echo history-marker-1; echo made-in-shell > ~/kept-by-shell; history -w; ls -l /tmp/.bash_history',
      )
      s.child.terminal.write('exit 0\r')
      expect(await s.child.exited).toBe(0)
    })
    expect(readFileSync(kept, 'utf8')).toBe('made-in-shell\n')
    expect(lstatSync(kept).uid).toBe(process.getuid!())
    writeFileSync(kept, 'host-wrote')
    expect(existsSync(join(agentHomeDir(dir, agentId), '.bash_history'))).toBe(false)
    expect(
      readdirSync(agentHomeDir(dir, agentId), { recursive: true }).filter((f) =>
        String(f).includes('bash_history'),
      ),
    ).toEqual([])
  },
  120_000,
)

const agentSandboxService = Effect.gen(function* () {
  return yield* AgentSandbox
})

const shellOnHost = async (
  request: Partial<Parameters<(typeof AgentSandbox)['Service']['shell']>[0]> = {},
  home = dir,
) => {
  const scope = Effect.runSync(Scope.make())
  const logs: ShellGatewayEvent[] = []
  let output = ''
  const process = await Effect.runPromise(
    Effect.flatMap(agentSandboxService, (a) =>
      a.shell({
        sessionId: undefined,
        agentId,
        credentials: new Map(),
        codemodeConfig: codemodeConfigOf([]),
        deniedHosts: new Set(),
        revoked: new AbortController().signal,
        columns: 100,
        rows: 30,
        output: (b) => (output += new TextDecoder().decode(b)),
        log: (e) => logs.push(e),
        ...request,
      }),
    ).pipe(Effect.provide(dockerSandboxLayer(home)), Scope.provide(scope)),
  )
  const run = async (script: string) => {
    const mark = crypto.randomUUID().slice(0, 8)
    const before = output.length
    process.write(new TextEncoder().encode(`${script}; echo "end-${mark}:$?"\r`))
    await until(
      async () => output.slice(before),
      (o) => new RegExp(`end-${mark}:\\d+`).test(o),
    )
    return executed(output.slice(before))
  }
  return {
    process,
    logs,
    run,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}

const shellContainers = async () =>
  (
    await docker(
      'ps',
      '-a',
      '--filter',
      `label=${dockerLabel(dir)}`,
      '--filter',
      'name=kurumi-shell-',
      '--format',
      '{{.Names}}',
    )
  ).out

test.skipIf(!enabled)(
  'Agent A の Shell からは B の Agent Home が見えず、B を選んだ Shell には B の Agent Home が ~ として見える',
  async () => {
    mkdirSync(agentHomeDir(dir, otherAgentId), { recursive: true })
    writeFileSync(join(agentHomeDir(dir, otherAgentId), 'b-shell-marker'), 'b home')
    const a = await shellOnHost()
    try {
      expect(await a.run(findFile('b-shell-marker'))).not.toContain('b-shell-marker')
    } finally {
      await a.close()
    }
    const b = await shellOnHost({ agentId: otherAgentId })
    try {
      expect(await b.run('cat ~/b-shell-marker')).toContain('b home')
    } finally {
      await b.close()
    }
  },
  120_000,
)

test.skipIf(!enabled)(
  'Host が作った Shell は、kurumi.internal への要求を、どの port でも理由 internal-api で断り、応答の header に理由を載せ、Denied Host も断る',
  async () => {
    const shell = await shellOnHost({ deniedHosts: new Set(['denied.test']) })
    try {
      const r = await shell.run(
        'curl -sv -m 10 -o /dev/null https://kurumi.internal/api/schedules 2>&1 | grep -i "x-kurumi-refused\\|HTTP/1.1 403"; curl -s -m 10 -o /dev/null -w "plain=%{http_code}\\n" http://kurumi.internal:8080/; curl -s -m 10 -o /dev/null -w "denied=%{http_code}\\n" http://denied.test/',
      )
      expect(r).toContain('x-kurumi-refused: internal-api')
      expect(r).toContain('plain=403')
      expect(r).toContain('denied=403')
      expect(shell.logs).toContainEqual(
        expect.objectContaining({
          kind: 'refused',
          host: 'kurumi.internal',
          port: 443,
          reason: 'internal-api',
        }),
      )
      expect(shell.logs).toContainEqual(
        expect.objectContaining({ kind: 'refused', host: 'denied.test', reason: 'denied-host' }),
      )
    } finally {
      await shell.close()
    }
  },
  120_000,
)

test.skipIf(!enabled)(
  '取り消しの合図が出ると、動いている Shell の Credential Gateway はその場で要求を受け付けなくなる。Docker がコンテナを止めたかには依らない',
  async () => {
    const revoked = new AbortController()
    const shell = await shellOnHost({
      deniedHosts: new Set(['denied.test']),
      revoked: revoked.signal,
    })
    try {
      const probe = 'curl -s -m 10 -o /dev/null -w "denied=%{http_code}\\n" http://denied.test/'
      expect(await shell.run(probe)).toContain('denied=403')
      revoked.abort()
      expect(await shell.run(probe)).toContain('denied=000')
    } finally {
      await shell.close()
    }
  },
  120_000,
)

test.skipIf(!enabled)(
  'Shell の Credential Gateway の記録は、kind・connection・host・port・method・status・reason の 7 欄だけで、path を含まない',
  async () => {
    const shell = await shellOnHost()
    try {
      await shell.run('curl -s -m 20 -o /dev/null "http://example.com/secret/path?token=abc"')
      const sent = shell.logs.find((e) => e.kind === 'sent')
      expect(sent).toMatchObject({
        kind: 'sent',
        host: 'example.com',
        port: 80,
        method: 'GET',
        status: expect.any(Number),
      })
      const allowed = new Set(['kind', 'connection', 'host', 'port', 'method', 'status', 'reason'])
      for (const e of shell.logs) expect(Object.keys(e).filter((k) => !allowed.has(k))).toEqual([])
      expect(JSON.stringify(shell.logs)).not.toContain('secret/path')
      expect(JSON.stringify(shell.logs)).not.toContain('token=abc')
    } finally {
      await shell.close()
    }
  },
  120_000,
)

test.skipIf(!enabled)(
  'Shell の Scope が閉じるとコンテナも消える。Host が落ちた後の起動の片付けは、Kurumi Home の名札で Shell を消し、Session の名札では消さず、残った Session としても数えない',
  async () => {
    const closed = await shellOnHost()
    await closed.run('echo up')
    expect(await shellContainers()).not.toBe('')
    await closed.close()
    expect(await shellContainers()).toBe('')

    const leftover = await shellOnHost({ sessionId })
    try {
      await leftover.run('echo up')
      const agentSandbox = await Effect.runPromise(
        agentSandboxService.pipe(Effect.provide(dockerSandboxLayer(dir))),
      )
      expect(await Effect.runPromise(agentSandbox.leftovers)).not.toContain(sessionId)
      await Effect.runPromise(agentSandbox.clear(sessionId))
      expect(await shellContainers()).not.toBe('')
      await Effect.runPromise(agentSandbox.clear())
      expect(await shellContainers()).toBe('')
    } finally {
      await leftover.close()
    }
  },
  120_000,
)

/** 実際の Host で Agent を作って消し、同じ名前で作り直す。Agent を作った 1 回ごとの識別子は、Host の記録から読む */
const recreatedAgent = async (host: Awaited<ReturnType<typeof startHost>>) => {
  const call = hostCall(host)
  const idOf = () => {
    const db = new Database(join(host.home, 'kurumi.db'), { readonly: true })
    try {
      return db.query<{ id: string }, []>("select id from agents where name = 'dev'").get()!.id
    } finally {
      db.close()
    }
  }
  expect((await call('POST', '/api/agents', { name: 'dev' })).status).toBe(201)
  const deletedId = idOf()
  expect((await call('DELETE', '/api/agents/dev')).status).toBe(204)
  expect((await call('POST', '/api/agents', { name: 'dev' })).status).toBe(201)
  const newId = idOf()
  const workspace = join(agentHomeDir(host.home, newId), 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'new-agent-marker'), 'new agent data')
  return { deletedId, newId, workspace }
}

const containersOf = async (id: string) =>
  (await docker('ps', '-aq', '--filter', `label=${agentLabel(id)}`)).out

test.skipIf(!enabled)(
  '消した Agent の Agent Sandbox を、同じ名前で Agent を作り直した後に起動しても、新しい Agent の置き場には届かず、書いたものも届かない',
  async () => {
    const host = await startHost('http://localhost:5173')
    try {
      const { deletedId, workspace } = await recreatedAgent(host)
      const stale = await shellOnHost({ agentId: deletedId }, host.home)
      try {
        expect(
          await stale.run('find / -path /proc -prune -o -name new-agent-marker -print 2>/dev/null'),
        ).not.toContain('new-agent-marker')
        await stale.run('echo old > ~/workspace/stale-agent-file')
      } finally {
        await stale.close()
      }
      await until(
        () => containersOf(deletedId),
        (c) => c === '',
      )
      expect(readdirSync(workspace)).toEqual(['new-agent-marker'])
      expect(
        existsSync(join(agentHomeDir(host.home, deletedId), 'workspace', 'stale-agent-file')),
      ).toBe(true)
    } finally {
      await host.stop()
    }
  },
  180_000,
)

test.skipIf(!enabled)(
  '消した Agent の残ったコンテナを後片付けしても、同じ名前で作り直した Agent のコンテナと置き場は残る',
  async () => {
    const host = await startHost('http://localhost:5173')
    try {
      const { deletedId, newId, workspace } = await recreatedAgent(host)
      const current = await shellOnHost({ agentId: newId }, host.home)
      const stale = await shellOnHost({ agentId: deletedId }, host.home)
      try {
        await current.run('echo up')
        await stale.run('echo up')
        const agentSandbox = await Effect.runPromise(
          agentSandboxService.pipe(Effect.provide(dockerSandboxLayer(host.home))),
        )
        expect(await Effect.runPromise(agentSandbox.shellLeftovers(deletedId))).toBe(1)
        await Effect.runPromise(agentSandbox.clearAgent(deletedId))
        expect(await containersOf(deletedId)).toBe('')
        expect(await containersOf(newId)).not.toBe('')
        expect(await current.run('cat ~/workspace/new-agent-marker')).toContain('new agent data')
        expect(readFileSync(join(workspace, 'new-agent-marker'), 'utf8')).toBe('new agent data')
        expect(await Effect.runPromise(agentSandbox.shellLeftovers(deletedId))).toBe(0)
      } finally {
        await current.close()
        await stale.close().catch(() => undefined)
        for (const id of [deletedId, newId])
          await until(
            () => containersOf(id),
            (c) => c === '',
          )
      }
    } finally {
      await host.stop()
    }
  },
  180_000,
)
