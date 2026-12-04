import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk'
import { Data, Effect, Schedule, Semaphore } from 'effect'

import { TooLarge, writeCapped } from './attachments.ts'

const execFileAsync = promisify(execFile)

export const agentContainerDir = join(import.meta.dir, '..', 'container')

// Dockerfile を変えるとタグも変わるので、同じタグのイメージがあれば作り直さずに使える。
export const agentImageTag = (dockerfilePath = join(agentContainerDir, 'Dockerfile')) =>
  `kurumi-agent:${createHash('sha256').update(readFileSync(dockerfilePath)).digest('hex').slice(0, 12)}`

export type GitIdentity = { readonly name: string; readonly email: string }

export type TurnSandbox = {
  readonly name: string
  readonly configDir: string
  readonly workspaceDir: string
  readonly homeDir: string
  readonly agentConfigDir: string
  /** このターンが受け取る受信の添付ファイルの置き場。コンテナには `/attachments` に読み取り専用で mount する */
  readonly attachmentsDir: string
  readonly token: string
  readonly git: GitIdentity
}

export type DockerConfig = {
  readonly image: string
  /** 全ターンのネットワークに繋ぐ、秘密を持たない中継。消えていたら、ターンが `start`（`startRelay`）で起こし直す */
  readonly relay: {
    readonly name: string
    readonly port: number
    readonly start: Effect.Effect<void, DockerCommandFailed>
  }
  /** ホストの CA の束（`ensureCa` の `bundlePath`）。コンテナには読み取り専用で mount する */
  readonly caBundlePath: string
  /** `uid:gid` */
  readonly user: string
  /** 起動時の掃除はこの名札のコンテナとネットワークを全部消すので、Kurumi の置き場所ごとに別の値にする */
  readonly label: string
  readonly limits?: Partial<{ memory: string; cpus: string; pids: number }>
}

export class DockerCommandFailed extends Data.TaggedError('DockerCommandFailed')<{
  readonly args: readonly string[]
  readonly cause: unknown
}> {}

/** `reason` はそのままエージェントに見える */
export class CopyOutFailed extends Data.TaggedError('CopyOutFailed')<{ readonly reason: string }> {}

export interface Sandbox {
  /** `spawn` の前に呼ぶ。ターンだけの `--internal` ネットワークを作り、中継を繋ぐ */
  createNetwork(turn: TurnSandbox): Effect.Effect<void, DockerCommandFailed>
  spawn(turn: TurnSandbox, options: SpawnOptions): SpawnedProcess
  /** コンテナ、中継の切り離し、ネットワークを消す。何度呼んでも、途中まで作った状態からでも片付く */
  dispose(turn: TurnSandbox): Effect.Effect<void, DockerCommandFailed>
  /**
   * コンテナの視点で `containerPath` を読み、`maxBytes` を超えない中身を `dest`（Host のパス）へ書く。
   * リンクもコンテナの中で解決されるので、Host のファイルへは逃げられない。
   */
  copyOut(
    turn: TurnSandbox,
    containerPath: string,
    dest: string,
    maxBytes: number,
  ): Effect.Effect<void, CopyOutFailed>
  readonly sweep: Effect.Effect<void, DockerCommandFailed>
}

const containerCaBundle = '/etc/kurumi/ca.pem'

export const containerAgentConfigDir = '/agent-config'

export const containerAttachmentsDir = '/attachments'

/** ルートは読み取り専用なので、イメージに焼いた記憶のプラグインはエージェントが書き換えられない */
export const containerMemoryPluginDir = '/opt/kurumi/memory-plugin'

/** Action の入口・案内の Skill を置いた plugin。イメージに焼く */
export const containerActionsPluginDir = '/opt/kurumi/actions-plugin'

const dummyOauthToken = 'kurumi-dummy-oauth-token'
const dummyGithubToken = 'kurumi-dummy-github-token'

// SDK はホストの環境変数を丸ごと渡してくるので、許可したものだけをホスト側で組み直す。
const containerEnv = (
  config: DockerConfig,
  turn: TurnSandbox,
  options: SpawnOptions,
): Record<string, string> => {
  const entrypoint = options.env['CLAUDE_CODE_ENTRYPOINT']
  const proxy = `http://kurumi:${turn.token}@${config.relay.name}:${config.relay.port}`
  return {
    ...(entrypoint === undefined ? {} : { CLAUDE_CODE_ENTRYPOINT: entrypoint }),
    CLAUDE_CONFIG_DIR: '/cfg',
    CLAUDE_CODE_OAUTH_TOKEN: dummyOauthToken,
    GH_TOKEN: dummyGithubToken,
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
    GIT_AUTHOR_NAME: turn.git.name,
    GIT_AUTHOR_EMAIL: turn.git.email,
    GIT_COMMITTER_NAME: turn.git.name,
    GIT_COMMITTER_EMAIL: turn.git.email,
    // 裏の仕事が残ると、result の後に CLI が自分で次のターンを始める。
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // settingSources: [] の下では、設定ファイルの autoMemoryEnabled は読まれない。
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
    // 承認待ちの Bash が最大 15 分待てるように、Bash の timeout の上限を 20 分にする（既定の timeout は変えない）。
    BASH_MAX_TIMEOUT_MS: '1200000',
    // CLI は system prompt の今日の日付をプロセスの時刻帯で作るので、利用者の Mac で動く Host の時刻帯に揃える。
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }
}

const containerHome = '/home/kurumi'

const dockerClientVariables = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG']

/** docker の client process に渡す環境。値は argv に載せず（host の ps に見える）、ここに入れて `-e KEY` で受け渡す。 */
export const dockerClientEnv = (
  config: DockerConfig,
  turn: TurnSandbox,
  options: SpawnOptions,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> => ({
  ...Object.fromEntries(
    dockerClientVariables.flatMap((key) => {
      const value = hostEnv[key]
      return value === undefined ? [] : [[key, value]]
    }),
  ),
  ...containerEnv(config, turn, options),
})

/** Docker はネットワークとコンテナの名前を別々に持つので、コンテナと同じ名前を使う */
export const turnNetwork = (turn: TurnSandbox) => turn.name

export const dockerRunArgs = (
  config: DockerConfig,
  turn: TurnSandbox,
  options: SpawnOptions,
): string[] => {
  const { memory = '2g', cpus = '2', pids = 256 } = config.limits ?? {}
  return [
    'run',
    '-i',
    '--rm',
    '--name',
    turn.name,
    '--label',
    config.label,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    config.user,
    '--pids-limit',
    String(pids),
    '--memory',
    memory,
    // --memory だけでは swap に逃げて上限にならない
    '--memory-swap',
    memory,
    '--cpus',
    cpus,
    '--read-only',
    // Docker の tmpfs は既定で noexec で、/tmp で作った実行ファイルが動かない
    '--tmpfs',
    '/tmp:exec',
    '--init',
    '-v',
    `${turn.configDir}:/cfg`,
    '-v',
    `${turn.workspaceDir}:/work`,
    '-v',
    `${turn.homeDir}:${containerHome}`,
    '-v',
    `${turn.agentConfigDir}:${containerAgentConfigDir}:ro`,
    '-v',
    `${turn.attachmentsDir}:${containerAttachmentsDir}:ro`,
    '-v',
    `${config.caBundlePath}:${containerCaBundle}:ro`,
    '-w',
    '/work',
    '--network',
    turnNetwork(turn),
    // docker の client が使う HOME と別の値なので、`-e KEY` で受け渡さず値を直接渡す。
    '-e',
    `HOME=${containerHome}`,
    ...Object.keys(containerEnv(config, turn, options)).flatMap((key) => ['-e', key]),
    config.image,
    'claude',
    ...options.args,
  ]
}

export const dockerOutput = (...args: string[]) =>
  Effect.tryPromise({
    try: async () => (await execFileAsync('docker', args, { timeout: 60_000 })).stdout,
    catch: (cause) => new DockerCommandFailed({ args, cause }),
  })

const missing = (error: DockerCommandFailed) =>
  /No such (container|network)|network \S+ not found/i.test(String(error.cause))

const removalInProgress = (error: DockerCommandFailed) =>
  /removal of container \S+ is already in progress/i.test(String(error.cause))

// --rm の削除の最中は、コンテナがまだネットワークに繋がっている。消し終えたコンテナへの rm -f は成功で返るので、それまで送り直す。
export const removeContainers = (...names: string[]) =>
  dockerOutput('rm', '-f', ...names).pipe(
    Effect.retry({ while: removalInProgress, schedule: Schedule.spaced('200 millis'), times: 50 }),
  )

const removeNetwork = (name: string, relay: string) =>
  dockerOutput('network', 'disconnect', '--force', name, relay).pipe(
    Effect.ignore,
    Effect.andThen(dockerOutput('network', 'rm', name)),
    Effect.catchIf(missing, () => Effect.void),
  )

export const dockerSandbox = (config: DockerConfig): Sandbox => {
  // 同時に中継が消えたのを見たターンが、互いに作り直した中継を消し合わないようにする
  const relayLock = Semaphore.makeUnsafe(1)
  const connectRelay = (network: string) =>
    dockerOutput('network', 'connect', network, config.relay.name)
  return {
    createNetwork: (turn) =>
      dockerOutput(
        'network',
        'create',
        '--internal',
        '--label',
        config.label,
        turnNetwork(turn),
      ).pipe(
        Effect.andThen(
          relayLock.withPermit(
            connectRelay(turnNetwork(turn)).pipe(
              Effect.catchIf(missing, () =>
                config.relay.start.pipe(Effect.andThen(connectRelay(turnNetwork(turn)))),
              ),
            ),
          ),
        ),
        Effect.asVoid,
      ),
    spawn: (turn, options) =>
      spawn('docker', dockerRunArgs(config, turn, options), {
        env: dockerClientEnv(config, turn, options),
        stdio: ['pipe', 'pipe', 'inherit'],
        signal: options.signal,
      }),
    dispose: (turn) =>
      removeContainers(turn.name).pipe(
        Effect.andThen(removeNetwork(turnNetwork(turn), config.relay.name)),
      ),
    copyOut: (turn, containerPath, dest, maxBytes) =>
      Effect.tryPromise({
        try: async () => {
          const child = spawn('docker', ['exec', turn.name, 'cat', '--', containerPath], {
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stderr = ''
          child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk).slice(-300)))
          const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
          try {
            await writeCapped(child.stdout, dest, maxBytes)
          } catch (error) {
            child.kill()
            throw error
          }
          const code = await closed
          if (code !== 0) {
            await rm(dest, { force: true })
            throw new Error(stderr.trim() || `cat exited with ${code}`)
          }
        },
        catch: (cause) =>
          new CopyOutFailed({
            reason:
              cause instanceof TooLarge
                ? `${maxBytes / 1024 / 1024} MiB の上限を超えています`
                : cause instanceof Error
                  ? cause.message
                  : String(cause),
          }),
      }),
    sweep: Effect.gen(function* () {
      const label = `label=${config.label}`
      const ids = (yield* dockerOutput('ps', '-aq', '--filter', label)).split('\n').filter(Boolean)
      if (ids.length > 0) yield* removeContainers(...ids)
      const networks = (yield* dockerOutput('network', 'ls', '-q', '--filter', label))
        .split('\n')
        .filter(Boolean)
      for (const network of networks) yield* removeNetwork(network, config.relay.name)
    }),
  }
}
