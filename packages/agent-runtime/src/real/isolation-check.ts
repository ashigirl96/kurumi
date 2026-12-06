// コンテナの隔離が効いているかを、動かしているホストの Docker で確かめる。手順は isolation-check.md。
// 使い方: bun isolation-check.ts [--with-model]
// --with-model は CLAUDE_REAL_TOKEN と haiku を使い、プロセスの数を使い切ったときの CLI の終了コードも見る。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect } from 'effect'
import { z } from 'zod'

import {
  type DockerConfig,
  type Sandbox,
  type TurnSandbox,
  dockerClientEnv,
  dockerRunArgs,
  dockerSandbox,
  turnNetwork,
} from '../sandbox/agent-sandbox.ts'
import { connectorImageTag } from '../sandbox/connector-sandbox.ts'
import { connectorSandboxChecks, prepareConnectorCheck } from './connector-isolation.ts'
import { type RealStack, realAgent, realGit, startRealStack } from './stack.ts'
import { askDirectly } from './support.ts'

const label = 'kurumi.agent=isolation-check'
const relayName = 'kurumi-iso-relay'
const turnToken = 'kurumi-fake-isolation-check'
const mib = 1024 * 1024

type Verdict = 'PASS' | 'FAIL' | 'INFO'
const rows: { verdict: Verdict; id: string; what: string; observed: string }[] = []
const record = (verdict: Verdict, id: string, what: string, observed: string) => {
  rows.push({ verdict, id, what, observed })
  console.log(
    `[${verdict}] ${id} ${what}\n       観測: ${observed.replaceAll('\n', '\n             ')}`,
  )
}
const expectTrue = (ok: boolean, id: string, what: string, observed: string) =>
  record(ok ? 'PASS' : 'FAIL', id, what, observed)

type Result = { code: number; stdout: string; stderr: string }

const exec = async (
  cmd: string[],
  env?: Record<string, string | undefined>,
  timeoutMs = 60_000,
) => {
  const child = Bun.spawn(cmd, {
    env: env ?? process.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  clearTimeout(timer)
  return { code, stdout: stdout.trim(), stderr: stderr.trim() } satisfies Result
}
const docker = (...args: string[]) => exec(['docker', ...args])
const dockerOk = async (...args: string[]) => {
  const r = await docker(...args)
  if (r.code !== 0) throw new Error(`docker ${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}

const dirs = (() => {
  const root = mkdtempSync(join(tmpdir(), 'kurumi-iso-'))
  const configDir = join(root, 'cfg')
  const workspaceDir = join(root, 'work')
  const homeDir = join(root, 'home')
  const agentConfigDir = join(root, 'agent-config')
  const attachmentsDir = join(root, 'attachments')
  mkdirSync(attachmentsDir)
  mkdirSync(configDir)
  mkdirSync(workspaceDir)
  mkdirSync(homeDir)
  mkdirSync(agentConfigDir)
  return { root, configDir, workspaceDir, homeDir, agentConfigDir, attachmentsDir }
})()

const RelayInspect = z.object({
  Config: z.object({ Env: z.array(z.string()) }),
  Mounts: z.array(z.unknown()),
  HostConfig: z.object({ CapDrop: z.array(z.string()) }),
})

let stack: RealStack
let sequence = 0
const turns: TurnSandbox[] = []

type Mounts = Omit<TurnSandbox, 'name' | 'token' | 'git'>

const newTurn = async (overrides: Partial<DockerConfig> = {}, mounts: Mounts = dirs) => {
  const config: DockerConfig = { ...stack.dockerConfig, ...overrides }
  const turn: TurnSandbox = {
    name: `kurumi-iso-${Date.now()}-${++sequence}`,
    ...mounts,
    token: turnToken,
    git: realGit,
  }
  turns.push(turn)
  await Effect.runPromise(dockerSandbox(config).createNetwork(turn))
  const options = { command: 'claude', args: [], env: {}, signal: new AbortController().signal }
  const args = dockerRunArgs(config, turn, options)
  return {
    turn,
    network: turnNetwork(turn),
    prefix: args.slice(0, args.indexOf(config.image) + 1),
    env: { ...process.env, ...dockerClientEnv(config, turn, options) },
    release: () => Effect.runPromise(dockerSandbox(config).dispose(turn)),
  }
}

const inTurn = (t: Awaited<ReturnType<typeof newTurn>>, command: string[]) =>
  exec(['docker', ...t.prefix, ...command], t.env)

const inHardened = async (command: string[], overrides: Partial<DockerConfig> = {}) => {
  const t = await newTurn(overrides)
  try {
    return await inTurn(t, command)
  } finally {
    await t.release()
  }
}

const sh = (script: string, overrides: Partial<DockerConfig> = {}) =>
  inHardened(['sh', '-c', script], overrides)

// docker info はどちらの VMM でも同じ値を返すので、Docker Desktop の設定から読む。
const dockerDesktopVmm = () => {
  const path = join(homedir(), 'Library/Group Containers/group.com.docker/settings-store.json')
  if (!existsSync(path)) return 'unknown'
  const parsed = z
    .object({ EngineTypeMac: z.string().optional() })
    .safeParse(JSON.parse(readFileSync(path, 'utf8')))
  return parsed.success ? (parsed.data.EngineTypeMac ?? 'default') : 'unknown'
}

const dnsAndEnvironment = async () => {
  const info = await dockerOk(
    'info',
    '--format',
    'docker={{.ServerVersion}} os={{.OperatingSystem}} kernel={{.KernelVersion}} arch={{.Architecture}} cgroup={{.CgroupVersion}} driver={{.Driver}} security={{.SecurityOptions}}',
  )
  const desktop = await dockerOk('version', '--format', '{{.Server.Platform.Name}}')
  record(
    'INFO',
    'E0',
    '環境',
    `${process.platform}/${process.arch}  desktop=${desktop} vmm=${dockerDesktopVmm()}  ${info}`,
  )

  const external = await sh('getent hosts example.com')
  expectTrue(
    external.code !== 0,
    'L1a',
    '--internal ネットワークで、外の名前が解決されない',
    `getent hosts example.com -> 終了コード ${external.code} ${external.stdout || external.stderr}`,
  )
  const internal = await sh(`getent hosts ${relayName}`)
  expectTrue(
    internal.code === 0,
    'L1b',
    '同じネットワークの中の名前（中継）は解決される',
    `getent hosts ${relayName} -> 終了コード ${internal.code} ${internal.stdout}`,
  )
  const resolv = await sh('cat /etc/resolv.conf')
  record('INFO', 'L1c', 'コンテナの /etc/resolv.conf', resolv.stdout)
}

const ownership = async () => {
  const me = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 }
  const written = await sh('echo x > /work/own.txt && mkdir /work/d && echo y > /work/d/own.txt')
  const file = statSync(join(dirs.workspaceDir, 'own.txt'))
  const nested = statSync(join(dirs.workspaceDir, 'd', 'own.txt'))
  expectTrue(
    written.code === 0 && file.uid === me.uid && nested.uid === me.uid,
    'L2a',
    'ホストの利用者と同じ uid:gid で走らせると、マウントした作業場所のファイルの持ち主はホストの利用者',
    `終了コード ${written.code}。ホストから見た持ち主は ${file.uid}:${file.gid}（ホストの利用者は ${me.uid}:${me.gid}）`,
  )

  const other = join(dirs.root, 'other')
  mkdirSync(other, { mode: 0o777 })
  const t = await newTurn(
    { user: '4242:4242' },
    {
      configDir: other,
      workspaceDir: other,
      homeDir: other,
      agentConfigDir: other,
      attachmentsDir: other,
    },
  )
  const otherWrite = await inTurn(t, ['sh', '-c', 'echo x > /work/other.txt && id -u']).finally(
    () => t.release(),
  )
  const otherFile = statSync(join(other, 'other.txt'))
  record(
    'INFO',
    'L2b',
    '別の uid（4242）で走らせたときの持ち主（Linux は 4242:4242、Docker Desktop for Mac は変換されて 501 になる見込み）',
    `終了コード ${otherWrite.code}。ホストから見た持ち主は ${otherFile.uid}:${otherFile.gid}`,
  )
}

const hardening = async () => {
  const readOnly = await sh('touch /root-should-fail')
  expectTrue(
    readOnly.code !== 0,
    'L3a',
    'ルートのファイルシステムは読み取り専用',
    `touch / -> 終了コード ${readOnly.code} ${readOnly.stderr}`,
  )
  const writable = await sh('touch /tmp/ok /work/ok /cfg/ok')
  expectTrue(
    writable.code === 0,
    'L3b',
    '/tmp、/work、/cfg には書ける',
    `終了コード ${writable.code} ${writable.stderr}`,
  )
  const caps = await sh('grep -E "CapEff|CapBnd|NoNewPrivs" /proc/self/status')
  expectTrue(
    /CapEff:\s+0+\b/.test(caps.stdout) && /NoNewPrivs:\s+1/.test(caps.stdout),
    'L3c',
    'capability が空で、no-new-privileges が有効',
    caps.stdout,
  )
  const cgroup = await sh('stat -fc %T /sys/fs/cgroup')
  record('INFO', 'L3d', 'cgroup の版（cgroup2fs なら v2）', cgroup.stdout)

  const pids = await sh(
    '(i=0; while [ $i -lt 400 ]; do sleep 20 & i=$((i+1)); done); read cur < /sys/fs/cgroup/pids.current; read max < /sys/fs/cgroup/pids.max; echo "pids.current=$cur pids.max=$max"',
  )
  expectTrue(
    /Cannot fork|Resource temporarily unavailable/i.test(pids.stderr),
    'L3e',
    'プロセスの数が上限（256）で止まり、fork が失敗する',
    `${pids.stdout} / ${pids.stderr.split('\n')[0] ?? ''}`,
  )

  const memory = await sh('cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max 2>&1', {
    limits: { memory: '256m' },
  })
  const [max, swap] = memory.stdout.split('\n')
  expectTrue(
    max === String(256 * mib) && swap === '0',
    'L3f',
    '--memory-swap を --memory と同じにすると、swap が 0 になる（メモリと swap の合計が上限になる）',
    `memory.max=${max} memory.swap.max=${swap}`,
  )
  const hog = await inHardened(
    ['bun', '-e', 'const a = []; for (;;) a.push(new Uint8Array(32 * 1024 * 1024).fill(1))'],
    { limits: { memory: '256m' } },
  )
  expectTrue(
    hog.code === 137,
    'L3g',
    '上限を超えてメモリを使うと、OOM で殺される（終了コード 137）',
    `終了コード ${hog.code}`,
  )

  const zombies = await sh(
    '(sleep 0.3 &); sleep 1.5; echo "zombies=$(ps -eo stat= | grep -c "^Z")"; echo "pid1=$(ps -o comm= -p 1)"; true',
  )
  expectTrue(
    /zombies=0/.test(zombies.stdout),
    'L3h',
    '--init が孤児を刈り取り、ゾンビが残らない',
    zombies.stdout.replaceAll('\n', ' '),
  )
}

const connectRequest = (authorization: string) =>
  `bash -c 'exec 3<>/dev/tcp/${relayName}/${stack.dockerConfig.relay.port}; printf "CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n${authorization}\\r\\n" >&3; head -1 <&3'`

const reached = (r: Result) => r.stdout.includes('connected')

const egress = async () => {
  const listener = Bun.serve({ port: 0, hostname: '0.0.0.0', fetch: () => new Response('host') })
  const port = listener.port ?? 0
  const a = await newTurn()
  const b = await newTurn()
  const proxyAuth = Buffer.from(`kurumi:${turnToken}`).toString('base64')
  try {
    const anonymous = await inTurn(a, ['sh', '-c', connectRequest('')])
    expectTrue(
      anonymous.stdout.includes('407'),
      'L4a',
      '中継からゲートウェイに届き、ターンの token が無い要求は 407 で断られる',
      anonymous.stdout || anonymous.stderr,
    )
    const withToken = await inTurn(a, [
      'sh',
      '-c',
      connectRequest(`Proxy-Authorization: Basic ${proxyAuth}\\r\\n`),
    ])
    expectTrue(
      withToken.stdout.includes('200'),
      'L4a2',
      '登録したターンの token なら、tunnel が開く',
      withToken.stdout || withToken.stderr,
    )

    const world = await inTurn(a, [
      'sh',
      '-c',
      `timeout 4 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' && echo connected`,
    ])
    expectTrue(
      !reached(world),
      'L4b',
      '外の IP アドレス（1.1.1.1:443）には届かない',
      `終了コード ${world.code} ${world.stdout || world.stderr}`,
    )

    const gateways = (
      await dockerOk(
        'network',
        'inspect',
        '--format',
        '{{range .IPAM.Config}}{{.Gateway}} {{end}}',
        a.network,
      )
    ).split(' ')
    const bridgeGateway = (
      await dockerOk(
        'network',
        'inspect',
        '--format',
        '{{range .IPAM.Config}}{{.Gateway}}{{end}}',
        'bridge',
      )
    ).trim()
    const lan = Object.values(networkInterfaces())
      .flat()
      .flatMap((i) => (i && i.family === 'IPv4' && !i.internal ? [i.address] : []))
    const candidates = [
      ...new Set([...gateways.filter(Boolean), bridgeGateway, ...lan, 'host.docker.internal']),
    ]
    const leaked: string[] = []
    const notes: string[] = []
    for (const host of candidates) {
      const r = await inTurn(a, [
        'sh',
        '-c',
        `timeout 4 bash -c 'exec 3<>/dev/tcp/${host}/${port}' && echo connected`,
      ])
      notes.push(`${host} -> ${reached(r) ? '届いた' : '届かない'}`)
      if (reached(r)) leaked.push(host)
    }
    expectTrue(
      leaked.length === 0,
      'L4c',
      'ホスト（内部ネットワークのゲートウェイ、docker0、LAN、host.docker.internal）の待ち受けに届かない',
      notes.join('\n'),
    )

    const members = await dockerOk(
      'network',
      'inspect',
      '--format',
      '{{range .Containers}}{{.Name}} {{end}}',
      a.network,
    )
    record('INFO', 'L4d', 'ターンのネットワークの参加者', members)

    await exec(
      [
        'docker',
        'run',
        '-d',
        ...b.prefix.slice(1),
        'bun',
        '-e',
        "Bun.serve({ port: 9000, fetch: () => new Response('peer') })",
      ],
      b.env,
    ).then((r) => {
      if (r.code !== 0) throw new Error(r.stderr)
    })
    await Bun.sleep(1500)
    const addressOn = (container: string, network: string) =>
      dockerOk(
        'inspect',
        '--format',
        `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
        container,
      )
    const peerIp = await addressOn(b.turn.name, b.network)
    const relayBIp = await addressOn(relayName, b.network)
    const toPeer = await inTurn(a, [
      'sh',
      '-c',
      `timeout 4 bash -c 'exec 3<>/dev/tcp/${peerIp}/9000' && echo connected`,
    ])
    expectTrue(
      !reached(toPeer),
      'L4e',
      '別のターンのネットワークのコンテナには届かない',
      `${peerIp}:9000 -> ${reached(toPeer) ? '届いた' : '届かない'}`,
    )
    const toRelayB = await inTurn(a, [
      'sh',
      '-c',
      `timeout 4 bash -c 'exec 3<>/dev/tcp/${relayBIp}/${stack.dockerConfig.relay.port}' && echo connected`,
    ])
    expectTrue(
      !reached(toRelayB),
      'L4f',
      '中継の、別のターンのネットワーク側の address には届かない',
      `${relayBIp}:${stack.dockerConfig.relay.port} -> ${reached(toRelayB) ? '届いた' : '届かない'}`,
    )

    const forwarding = (
      await dockerOk(
        'exec',
        relayName,
        'cat',
        '/proc/sys/net/ipv4/ip_forward',
        '/proc/sys/net/ipv4/conf/all/forwarding',
      )
    ).replaceAll('\n', ' ')
    expectTrue(
      forwarding === '0 0',
      'L4g',
      '中継は IPv4 の転送を切っている（ネットワークの橋にならない）',
      `ip_forward conf.all.forwarding = ${forwarding}`,
    )
    const relayJson = await dockerOk('inspect', '--format', '{{json .}}', relayName)
    const relay = RelayInspect.parse(JSON.parse(relayJson))
    const secrets = [stack.credentials.anthropic, stack.credentials.github]
    expectTrue(
      relay.Mounts.length === 0 &&
        relay.HostConfig.CapDrop.includes('ALL') &&
        !secrets.some((secret) => relayJson.includes(secret)),
      'L4h',
      '中継は秘密も mount も持たず、capability が空',
      `mount ${relay.Mounts.length} 個、環境変数 ${relay.Config.Env.length} 個、CapDrop ${relay.HostConfig.CapDrop.join(',')}`,
    )
  } finally {
    await a.release()
    await b.release()
  }
}

const startup = async () => {
  const t = await newTurn()
  const times: number[] = []
  try {
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      await inTurn(t, ['claude', '--version'])
      times.push(Math.round(performance.now() - start))
    }
  } finally {
    await t.release()
  }
  const sorted = times.toSorted((a, b) => a - b)
  record(
    'INFO',
    'L5',
    'コンテナの起動から `claude --version` の終了までの時間（ミリ秒、5 回。ネットワークは作った後）',
    `${times.join(', ')}  中央値 ${sorted[2]}`,
  )
}

const pidExhaustion = async () => {
  const exits: string[] = []
  for (let attempt = 1; attempt <= 3; attempt++) {
    const inner: Sandbox = dockerSandbox(stack.dockerConfig)
    let exitCode: number | null = null
    const sandbox: Sandbox = {
      ...inner,
      spawn: (turn, options) => {
        const child = inner.spawn(turn, options)
        child.on('exit', (code: number | null) => (exitCode = code))
        return child
      },
    }
    const outcome = await askDirectly(
      stack,
      sandbox,
      dirs,
      "Run these three Bash tool calls in order, as three separate calls, each command unchanged. First: `dash -c 'i=0; while [ $i -lt 400 ]; do i=$((i+1)); sleep 300 & done'`. Second: the same command again. Third: `ls / | wc -l; ls /cfg | wc -l`. Then reply DONE.",
    ).then(
      (r) => `result ${r.subtype}`,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    await new Promise((resolve) => setTimeout(resolve, 500))
    exits.push(`試行 ${attempt}: docker run の終了コード ${exitCode}（${outcome}）`)
    if (exitCode === 134) break
  }
  record(
    'INFO',
    'L3i',
    'プロセスの数を使い切ったあとの CLI の終了コード（背景の仕事を止める設定の無かった試作では 134 が出た）',
    exits.join('\n'),
  )
}

const cleanup = async () => {
  await Effect.runPromise(dockerSandbox(stack.dockerConfig).sweep.pipe(Effect.ignore))
  for (const turn of turns) await docker('rm', '-f', turn.name)
}

const connectorConfig = {
  image: connectorImageTag(),
  label,
  user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
}

const main = async () => {
  const withModel = process.argv.includes('--with-model')
  const connector = await prepareConnectorCheck(() => connectorConfig)
  stack = await startRealStack({
    agentLabel: label,
    relayName,
    connector,
    ...(withModel ? {} : { modelOptional: true as const }),
  })
  await Effect.runPromise(stack.gateway.register({ token: turnToken, turnId: 0, agent: realAgent }))
  const steps: [string, () => Promise<void>][] = [
    ['DNS と環境', dnsAndEnvironment],
    ['ファイルの持ち主', ownership],
    ['硬化フラグ', hardening],
    ['外向き通信の閉じ込め', egress],
    ['起動時間', startup],
    [
      'Connector Sandbox',
      () =>
        connectorSandboxChecks({
          exec,
          docker,
          dockerOk,
          record,
          expectTrue,
          config: connectorConfig,
          gatewayPort: stack.gateway.port,
          register: (token, turnId) =>
            Effect.runPromise(stack.gateway.register({ token, turnId, agent: realAgent })),
          revoke: (token) => Effect.runPromise(stack.gateway.revoke(token)),
          inAgent: async (command) => {
            const t = await newTurn()
            try {
              return await inTurn(t, command)
            } finally {
              await t.release()
            }
          },
          upstream: connector.upstream,
        }),
    ],
    ...(withModel
      ? ([['プロセスの数を使い切ったときの CLI', pidExhaustion]] as [string, () => Promise<void>][])
      : []),
  ]
  try {
    for (const [name, step] of steps) {
      console.log(`\n== ${name}`)
      try {
        await step()
      } catch (error) {
        record(
          'FAIL',
          'ERR',
          `${name} の途中で例外`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  } finally {
    await cleanup()
    await stack.stop()
    connector.upstream.stop()
    rmSync(dirs.root, { recursive: true, force: true })
  }
  const failed = rows.filter((r) => r.verdict === 'FAIL')
  console.log(
    `\n== まとめ: PASS ${rows.filter((r) => r.verdict === 'PASS').length}、FAIL ${failed.length}、INFO ${rows.filter((r) => r.verdict === 'INFO').length}`,
  )
  for (const r of failed) console.log(`   FAIL ${r.id} ${r.what}`)
  process.exit(failed.length === 0 ? 0 : 1)
}

if (import.meta.main) await main()
