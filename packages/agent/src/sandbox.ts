import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type SandboxSpec = {
  readonly name: string
  readonly label: string
  /** Agent のコンテナにだけ付ける。会話記録を mount したまま残ったものを、Host が覚えていなくても見分ける */
  readonly sessionLabel: string
  readonly image: string
  /** `uid:gid` */
  readonly user: string
  readonly configDir: string
  readonly codemodeDir: string
  /** Kurumi Instructions */
  readonly instructionsDir: string
  /** Run ごとの Action の案内。読み取り専用の instructionsDir には runc が mount 先を作れないので、そこに置いた同じ名前のファイルに重ねる */
  readonly actionsRule: string
  readonly workDir: string
  /** Session の会話記録の置き場。/cfg の残りは Run ごとに新しい */
  readonly projectsDir: string
  readonly homeDir: string
  readonly caBundlePath: string
  readonly gatewayPort: number
  readonly proxyToken: string
}

export type Sandbox = {
  readonly spawn: (
    command: readonly string[],
    options?: { readonly env?: Record<string, string>; readonly signal?: AbortSignal },
  ) => ChildProcessByStdio<Writable, Readable, null>
}

const relayPort = 3128
const containerCaBundle = '/etc/kurumi/ca.pem'
const containerHome = '/home/kurumi'

const relayName = (spec: SandboxSpec) => `${spec.name}-relay`

/** CLI と gh は資格情報が無いと要求を送らないので、偽の値を渡す */
export const containerEnv = (spec: SandboxSpec): Record<string, string> => {
  const proxy = `http://kurumi:${spec.proxyToken}@${relayName(spec)}:${relayPort}`
  return {
    CLAUDE_CONFIG_DIR: '/cfg',
    CLAUDE_CODE_OAUTH_TOKEN: 'kurumi-dummy-oauth-token',
    GH_TOKEN: 'kurumi-dummy-github-token',
    // curl は小文字の http_proxy しか読まない
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    NODE_USE_ENV_PROXY: '1',
    // コンテナの中で起こしたサーバーへの要求は Credential Gateway に断られる
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    SSL_CERT_FILE: containerCaBundle,
    NODE_EXTRA_CA_CERTS: containerCaBundle,
    GIT_SSL_CAINFO: containerCaBundle,
    REQUESTS_CA_BUNDLE: containerCaBundle,
    // 裏の仕事は、最初の result でコンテナごと消える
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // CLI は system prompt の今日の日付をプロセスの時刻帯で作る
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }
}

/** 値は argv に載せず（ホストの ps に見える）、docker の client の環境から `-e KEY` で渡す */
export const dockerRunArgs = (
  spec: SandboxSpec,
  command: readonly string[],
  envKeys: readonly string[],
): string[] => [
  'run',
  '-i',
  '--rm',
  '--init',
  '--name',
  spec.name,
  '--label',
  spec.label,
  '--label',
  spec.sessionLabel,
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--user',
  spec.user,
  '--pids-limit',
  '256',
  '--memory',
  '2g',
  // --memory だけでは swap に逃げて上限にならない
  '--memory-swap',
  '2g',
  '--cpus',
  '2',
  '--read-only',
  // Docker の tmpfs は既定で noexec で、/tmp で作った実行ファイルが動かない
  '--tmpfs',
  '/tmp:exec',
  '-v',
  `${spec.configDir}:/cfg`,
  '-v',
  `${spec.projectsDir}:/cfg/projects`,
  '-v',
  `${spec.codemodeDir}:/.codemode:ro`,
  '-v',
  `${spec.instructionsDir}:/etc/claude-code:ro`,
  '-v',
  `${spec.actionsRule}:/etc/claude-code/.claude/rules/kurumi-actions.md:ro`,
  '-v',
  `${spec.workDir}:/work`,
  '-v',
  `${spec.homeDir}:${containerHome}`,
  '-v',
  `${spec.caBundlePath}:${containerCaBundle}:ro`,
  '-w',
  '/work',
  '--network',
  spec.name,
  '-e',
  `HOME=${containerHome}`,
  ...envKeys.flatMap((key) => ['-e', key]),
  spec.image,
  ...command,
]

// host.docker.internal がホストの 127.0.0.1 に届くのは Docker Desktop だけ
const forwarder = (gatewayPort: number) => `
import { connect, createServer } from 'node:net'
createServer((client) => {
  const up = connect(${gatewayPort}, 'host.docker.internal')
  client.pipe(up).pipe(client)
  const close = () => (client.destroy(), up.destroy())
  up.on('error', close)
  client.on('error', close)
  up.on('close', close)
  client.on('close', close)
}).listen(${relayPort}, '0.0.0.0', () => console.log('listening'))
`

export const relayRunArgs = (spec: SandboxSpec): string[] => [
  'run',
  '-d',
  '--rm',
  '--name',
  relayName(spec),
  '--label',
  spec.label,
  '--network',
  'bridge',
  // Docker のコンテナの netns は ip_forward が既定で 1 なので、ネットワークの間の転送を止める
  '--sysctl',
  'net.ipv4.ip_forward=0',
  '--sysctl',
  'net.ipv4.conf.all.forwarding=0',
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--read-only',
  '--tmpfs',
  '/tmp',
  '--user',
  spec.user,
  '--memory',
  '128m',
  '--pids-limit',
  '64',
  spec.image,
  'bun',
  '-e',
  forwarder(spec.gatewayPort),
]

const docker = async (...args: string[]) =>
  (await execFileAsync('docker', args, { timeout: 60_000 })).stdout

const dockerClientEnv = () =>
  Object.fromEntries(
    ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'].flatMap((key) => {
      const value = process.env[key]
      return value === undefined ? [] : [[key, value]]
    }),
  )

/** 途中まで作った状態からでも片付く */
export const removeSandbox = async (spec: SandboxSpec) => {
  await docker('rm', '-f', spec.name, relayName(spec)).catch(() => {})
  await docker('network', 'rm', spec.name).catch(() => {})
}

const labelFilters = (labels: readonly string[]) =>
  labels.flatMap((l) => ['--filter', `label=${l}`])

/** 名札をすべて持つコンテナの ID。Docker に問い合わせられなければ throw する */
export const labeledContainers = async (labels: readonly string[]) =>
  (await docker('ps', '-aq', ...labelFilters(labels))).split('\n').filter(Boolean)

/** Docker に問い合わせられなければ throw する */
export const labelValues = async (labels: readonly string[], key: string) =>
  (await docker('ps', '-a', ...labelFilters([...labels, key]), '--format', `{{.Label "${key}"}}`))
    .split('\n')
    .filter(Boolean)

/** 名札をすべて持つコンテナを消す。消せなければ throw する */
export const removeLabeledContainers = async (labels: readonly string[]) => {
  const ids = await labeledContainers(labels)
  if (ids.length > 0) await docker('rm', '-f', ...ids)
}

/** finalizer の走らなかった Run（Host の kill -9 など）が残した、名札の付いたコンテナとネットワークを消す */
export const removeLabeled = async (label: string) => {
  await removeLabeledContainers([label])
  await docker('network', 'prune', '-f', '--filter', `label=${label}`)
}

export const openSandbox = async (spec: SandboxSpec): Promise<Sandbox> => {
  try {
    await docker('network', 'create', '--internal', '--label', spec.label, spec.name)
    await docker(...relayRunArgs(spec))
    await docker('network', 'connect', spec.name, relayName(spec))
    for (
      let attempt = 0;
      !(await docker('logs', relayName(spec))).includes('listening');
      attempt++
    ) {
      if (attempt >= 50) throw new Error('the relay did not start listening')
      await Bun.sleep(100)
    }
  } catch (e) {
    await removeSandbox(spec)
    throw e
  }
  return {
    spawn: (command, options = {}) => {
      const env = { ...containerEnv(spec), ...options.env }
      return spawn('docker', dockerRunArgs(spec, command, Object.keys(env)), {
        env: { ...dockerClientEnv(), ...env },
        stdio: ['pipe', 'pipe', 'inherit'],
        signal: options.signal,
      })
    },
  }
}
