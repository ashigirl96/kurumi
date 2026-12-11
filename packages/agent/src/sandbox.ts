import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type SandboxBase = {
  readonly name: string
  readonly label: string
  /** Agent を作った 1 回ごとの識別子の名札。名前ではないので、消した Agent と同じ名前の Agent に重ならない */
  readonly agentLabel: string
  readonly image: string
  /** `uid:gid` */
  readonly user: string
  /** この Agent Sandbox だけの Codemode の設定 */
  readonly codemodeDir: string
  /** この Run だけの Action の案内。Kurumi Instructions の同じ場所に重ねる */
  readonly actionGuide: string | undefined
  readonly instructionsDir: string
  /** Agent の HOME。全 Session で共通で、Run をまたいで残る */
  readonly agentHomeDir: string
  readonly caBundlePath: string
  readonly gatewaySocketDir: string
  readonly proxyToken: string
}

export type SandboxSpec = SandboxBase &
  (
    | {
        readonly kind: 'run'
        /** Agent のコンテナにだけ付ける。会話記録を mount したまま残ったものを、Host が覚えていなくても見分ける */
        readonly sessionLabel: string
        readonly configDir: string
        /** Session の会話記録の置き場。/cfg の残りは Run ごとに新しい */
        readonly projectsDir: string
        /** その Session の Run にだけ、Agent Home の `session/` に重ねて見せる */
        readonly sessionWorkspaceDir: string
      }
    | {
        readonly kind: 'shell'
        readonly sessionWorkspaceDir: string | undefined
      }
  )

type ShellChild = {
  readonly terminal: Bun.Terminal
  /** 端末に残った出力を `onData` に渡し終えてから終わる */
  readonly exited: Promise<number>
  readonly kill: () => void
}

export type Sandbox = {
  readonly spawn: (
    command: readonly string[],
    options?: { readonly env?: Record<string, string>; readonly signal?: AbortSignal },
  ) => ChildProcessByStdio<Writable, Readable, null>
  /** 作った Agent Sandbox のコンテナを消す。消せたかを返す */
  readonly remove: () => Promise<boolean>
  readonly spawnShell: (
    size: { readonly columns: number; readonly rows: number },
    onData: (bytes: Uint8Array) => void,
  ) => ShellChild
  /** spawn したコンテナが Credential Gateway に繋げず終わっていれば、Run の失敗の理由 */
  readonly setupFailure: () => string | undefined
}

const proxyPort = 3128
const containerCaBundle = '/etc/kurumi/ca.pem'
const containerHome = '/home/kurumi'
export const containerWorkspace = `${containerHome}/workspace`
const containerSessionWorkspace = `${containerHome}/session`
/** cwd に依らず、会話記録をこの名前のディレクトリの下に置かせる */
export const transcriptDirName = 'kurumi'
/** Codemode は cwd から上へ最も近い .codemode を設定に使う。HOME の .codemode は cwd の祖先になり、/.codemode は HOME の外の cwd から見つかるので、両方に置く */
const containerCodemodeDir = `${containerHome}/.codemode`
const kurumiPluginsSubpath = 'home/kurumi/.codemode/plugins'
const containerGatewayDir = '/run/kurumi'
/** Docker は読み取り専用の mount の中に mount 先を作れないので、Kurumi Instructions の中にこの名前の空のファイルを置く */
const containerActionGuide = '/etc/claude-code/.claude/rules/kurumi-actions.md'

/** Docker Desktop では、ソケットのファイルだけを mount すると非 root の利用者が EACCES になるので、ディレクトリごと渡す */
export const gatewaySocket = (gatewaySocketDir: string) => join(gatewaySocketDir, 'gateway.sock')

const gatewayUnreachableExitCode = 69

/** Claude Code のユーザーの範囲を、Run ごとの /cfg から Agent Home の `.claude/` に読ませる */
const configLinks = ['settings.json', 'skills', 'agents'] as const

/** CLI と gh は資格情報が無いと要求を送らないので、偽の値を渡す */
export const containerEnv = (spec: SandboxSpec): Record<string, string> => {
  const proxy = `http://kurumi:${spec.proxyToken}@127.0.0.1:${proxyPort}`
  return {
    CLAUDE_CONFIG_DIR: '/cfg',
    CLAUDE_CODE_PROJECT_DIR_NAME: transcriptDirName,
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
    // bash の履歴は Agent Home に残すと、後の Run の Agent が読む
    ...(spec.kind === 'shell' ? { HISTFILE: shellHistFile } : {}),
  }
}

const shellHistFile = '/tmp/.bash_history'

/** 値は argv に載せず（ホストの ps に見える）、docker の client の環境から `-e KEY` で渡す */
export const dockerRunArgs = (
  spec: SandboxSpec,
  command: readonly string[],
  envKeys: readonly string[],
): string[] => [
  'run',
  spec.kind === 'shell' ? '-it' : '-i',
  '--rm',
  '--init',
  '--name',
  spec.name,
  '--label',
  spec.label,
  '--label',
  spec.agentLabel,
  ...(spec.kind === 'run' ? ['--label', spec.sessionLabel] : []),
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
  ...(spec.kind === 'run'
    ? ['-v', `${spec.configDir}:/cfg`, '-v', `${spec.projectsDir}:/cfg/projects`]
    : []),
  '-v',
  `${spec.codemodeDir}:${containerCodemodeDir}:ro`,
  '-v',
  `${spec.codemodeDir}:/.codemode:ro`,
  '-v',
  `${spec.instructionsDir}:/etc/claude-code:ro`,
  ...(spec.actionGuide === undefined
    ? []
    : ['-v', `${spec.actionGuide}:${containerActionGuide}:ro`]),
  '-v',
  `${spec.agentHomeDir}:${containerHome}`,
  ...(spec.sessionWorkspaceDir === undefined
    ? []
    : ['-v', `${spec.sessionWorkspaceDir}:${containerSessionWorkspace}`]),
  // 書き込める HOME がイメージの中身を隠すので、Plugin のディレクトリだけを読み取り専用で重ねる
  ...(spec.kind === 'run'
    ? [
        '--mount',
        `type=image,source=${spec.image},image-subpath=${kurumiPluginsSubpath},target=${containerCodemodeDir}/plugins`,
      ]
    : []),
  '-v',
  `${spec.caBundlePath}:${containerCaBundle}:ro`,
  '-w',
  containerWorkspace,
  '-v',
  `${spec.gatewaySocketDir}:${containerGatewayDir}:ro`,
  '--network',
  'none',
  '--entrypoint',
  '/usr/local/bin/kurumi-entry',
  '-e',
  `HOME=${containerHome}`,
  ...envKeys.flatMap((key) => ['-e', key]),
  spec.image,
  ...command,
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

const shellClientEnv = () => ({ ...dockerClientEnv(), DOCKER_CLI_HINTS: 'false' })

/** Kurumi Home ごとに分け、ほかの Home の Host が動かしている Run を消さない */
export const dockerLabel = (home: string) => `dev.kurumi.home=${home}`

export const agentLabel = (agentId: string) => `dev.kurumi.agent=${agentId}`

export const sessionLabelKey = 'dev.kurumi.session'

export const sessionLabel = (sessionId: string) => `${sessionLabelKey}=${sessionId}`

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

export const createSandbox = (spec: SandboxSpec): Sandbox => {
  let gatewayUnreachable = false
  return {
    spawn: (command, options = {}) => {
      if (spec.kind !== 'run') throw new Error('only a run sandbox spawns a process over pipes')
      // Linux の Docker は、bind mount の中に無い入れ子の mount 先を root の持ち物で作り、Host が Run の後に消せなくなる
      mkdirSync(join(spec.configDir, 'projects'), { recursive: true, mode: 0o700 })
      for (const name of configLinks)
        try {
          symlinkSync(`${containerHome}/.claude/${name}`, join(spec.configDir, name))
        } catch (e) {
          if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e
        }
      const env = { ...containerEnv(spec), ...options.env }
      const child = spawn('docker', dockerRunArgs(spec, command, Object.keys(env)), {
        env: { ...dockerClientEnv(), ...env },
        stdio: ['pipe', 'pipe', 'inherit'],
        signal: options.signal,
      })
      child.once('exit', (code) => {
        if (code === gatewayUnreachableExitCode) gatewayUnreachable = true
      })
      return child
    },
    spawnShell: ({ columns, rows }, onData) => {
      if (spec.kind !== 'shell') throw new Error('only a shell sandbox spawns a terminal')
      const env = containerEnv(spec)
      const eof = Promise.withResolvers<void>()
      const child = Bun.spawn(['docker', ...dockerRunArgs(spec, ['bash'], Object.keys(env))], {
        env: { ...shellClientEnv(), ...env },
        terminal: {
          cols: columns,
          rows,
          data: (_, bytes) => onData(bytes),
          exit: () => eof.resolve(),
        },
      })
      const exited = child.exited.then(async (code) => {
        if (code === gatewayUnreachableExitCode) gatewayUnreachable = true
        // 子プロセスの終了は端末の EOF と別に届くので残りの出力を待つが、EOF が来ないこともあるので待ち続けない
        await Promise.race([eof.promise, Bun.sleep(1_000)])
        return code
      })
      return { terminal: child.terminal!, exited, kill: () => child.kill() }
    },
    remove: () =>
      docker('rm', '-f', spec.name).then(
        () => true,
        () => false,
      ),
    setupFailure: () =>
      gatewayUnreachable
        ? 'the agent sandbox could not reach the Credential Gateway through its Unix socket; see the Host log for the cause'
        : undefined,
  }
}
