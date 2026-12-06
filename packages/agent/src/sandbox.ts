import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** 1 回の実行のコンテナ・ネットワーク・中継を決める値 */
export type SandboxSpec = {
  /** コンテナとネットワークの名前。中継はこれに `-relay` を付ける */
  readonly name: string
  /** 作ったコンテナとネットワークに付ける名札 */
  readonly label: string
  readonly image: string
  /** `uid:gid`。Docker Desktop for Mac は mount のファイルをホストの利用者に写すので、ホストの利用者にする */
  readonly user: string
  readonly configDir: string
  readonly workspaceDir: string
  readonly homeDir: string
  /** Credential Gateway の CA を足した証明書の束。読み取り専用で mount する */
  readonly caBundlePath: string
  /** ホストの `127.0.0.1` で待つ Credential Gateway の port */
  readonly gatewayPort: number
  /** Credential Gateway のプロキシの資格情報。本物の秘密ではない */
  readonly token: string
}

export type Sandbox = {
  /** 外へ出られないネットワークの上で、イメージの `command` を動かす */
  readonly spawn: (
    command: readonly string[],
    options?: { readonly env?: Record<string, string>; readonly signal?: AbortSignal },
  ) => ChildProcessByStdio<Writable, Readable, null>
  /** コンテナ・中継・ネットワークを消す。途中まで作った状態からでも片付く */
  readonly dispose: () => Promise<void>
}

const relayPort = 3128
const containerCaBundle = '/etc/kurumi/ca.pem'
const containerHome = '/home/kurumi'

const relayName = (spec: SandboxSpec) => `${spec.name}-relay`

/** コンテナの中の環境。本物の秘密は入れない。CLI と gh は、値が無いと要求を送らないので偽の値を渡す */
export const containerEnv = (spec: SandboxSpec): Record<string, string> => {
  const proxy = `http://kurumi:${spec.token}@${relayName(spec)}:${relayPort}`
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
    SSL_CERT_FILE: containerCaBundle,
    NODE_EXTRA_CA_CERTS: containerCaBundle,
    GIT_SSL_CAINFO: containerCaBundle,
    REQUESTS_CA_BUNDLE: containerCaBundle,
    // 裏の仕事が残ると、result の後に CLI が自分で次のターンを始める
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
  `${spec.workspaceDir}:/work`,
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

/** 中継は秘密を持たない。bridge に居て、実行のネットワークの中の接続を Credential Gateway へ流すだけ */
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

/**
 * `--internal`（外へ出る経路の無い）ネットワークを作り、中継だけを繋ぐ。
 * コンテナの外への通信は、中継と Credential Gateway を通る経路しかない。
 */
export const openSandbox = async (spec: SandboxSpec): Promise<Sandbox> => {
  const dispose = async () => {
    await docker('rm', '-f', spec.name, relayName(spec)).catch(() => {})
    await docker('network', 'rm', spec.name).catch(() => {})
  }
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
    await dispose()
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
    dispose,
  }
}
