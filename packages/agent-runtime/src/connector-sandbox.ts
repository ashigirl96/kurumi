import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { ConnectorRef } from '@kurumi/connections/model'

import { maxLineBytes } from './connector-wire.ts'

const execFileAsync = promisify(execFile)

export const connectorContainerDir = join(import.meta.dir, '..', 'connector-container')

/** build のコンテキストの、`.dockerignore` が外さない全部のファイル。名前順に `名前\0中身\0` を hash して、タグにする */
export const connectorImageTag = (contextDir = connectorContainerDir) => {
  const ignored = new Set(
    readFileSync(join(contextDir, '.dockerignore'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== ''),
  )
  const hash = createHash('sha256')
  for (const name of readdirSync(contextDir).toSorted()) {
    if (ignored.has(name)) continue
    if (!statSync(join(contextDir, name)).isFile())
      throw new Error(`${name} in the connector image context is not a file`)
    hash
      .update(`${name}\0`)
      .update(readFileSync(join(contextDir, name)))
      .update('\0')
  }
  return `kurumi-connector:${hash.digest('hex').slice(0, 12)}`
}

export type ConnectorConfig = {
  readonly image: string
  /** 取り残しを Agent Sandbox と一緒に掃除できるよう、同じ名札にする */
  readonly label: string
  /** `uid:gid` */
  readonly user: string
}

export type ConnectorRunOptions = {
  readonly name: string
  readonly connector: ConnectorRef
  readonly mode: 'run' | 'declare'
  /** 外から足した Connector の固定の置き場。同梱の Connector には無い */
  readonly mount?: string
}

// docker の client の設定 `proxies` は、`-e` に名前の出ていないプロキシの変数を、起こすコンテナに足す。
// 値を渡さずに名前だけを `-e` に書くと、足されず、client の環境にも無いので、コンテナには入らない。
const proxyVariables = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'FTP_PROXY', 'ALL_PROXY'].flatMap(
  (v) => [v, v.toLowerCase()],
)

/** Connector Sandbox のどれにも付ける守り。root は読むだけ、権限は無し、Host の環境は HOME のほか渡さない */
const confined = (
  config: ConnectorConfig,
  o: {
    readonly name: string
    readonly label: string
    readonly network: 'none' | 'bridge'
    readonly tmp: string
    readonly pids: number
    readonly memory: string
  },
): string[] => [
  '--rm',
  '--init',
  '--pull=never',
  '--name',
  o.name,
  '--label',
  o.label,
  '--network',
  o.network,
  '--read-only',
  '--tmpfs',
  `/tmp:rw,nosuid,nodev,size=${o.tmp}`,
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--user',
  config.user,
  '--pids-limit',
  String(o.pids),
  '--memory',
  o.memory,
  '--memory-swap',
  o.memory,
  '--cpus',
  '1',
  '-e',
  'HOME=/tmp',
  ...proxyVariables.flatMap((v) => ['-e', v]),
]

/** docker の client に渡す環境は、docker を見つけて繋ぐための変数だけ */
const dockerClientEnv = () =>
  Object.fromEntries(
    ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'].flatMap((k) =>
      process.env[k] === undefined ? [] : [[k, process.env[k]]],
    ),
  )

/** Turn の sandbox と宣言の取り出しの引数。ネットワークも Credential も Agent のファイルも持たない */
export const connectorRunArgs = (config: ConnectorConfig, o: ConnectorRunOptions): string[] => [
  'run',
  '-i',
  ...confined(config, {
    name: o.name,
    // 宣言の取り出しは CLI の子なので、動いている Host の掃除に巻き込まれない別の名札にする
    label: o.mode === 'run' ? config.label : `${config.label}.declare`,
    network: 'none',
    tmp: '64m',
    pids: 128,
    memory: '512m',
  }),
  '-w',
  '/opt/connector',
  ...(o.mount === undefined ? [] : ['-v', `${o.mount}:/connector:ro`]),
  config.image,
  'bun',
  ...(o.connector.origin === 'mcp'
    ? ['/opt/connector/mcp.ts']
    : [
        '/opt/connector/codemode.ts',
        o.mode,
        o.connector.name,
        ...(o.mount === undefined ? [] : ['/connector']),
      ]),
]

export type FetchOptions = {
  readonly name: string
  /** `bun add` に渡す元。レジストリの指定か、`sourceDir` を mount した `/source` */
  readonly source: string
  /** 空の置き場。ここだけが書き込める */
  readonly stage: string
  /** 手元の path から取るときの、その path（読み取りだけ） */
  readonly sourceDir?: string
}

/** 取得の sandbox。ネットワークだけを持ち、Credential・Agent のファイル・Host の環境は持たない。置き場以外は何も書けない */
export const connectorFetchArgs = (config: ConnectorConfig, o: FetchOptions): string[] => [
  'run',
  ...confined(config, {
    name: o.name,
    label: `${config.label}.fetch`,
    network: 'bridge',
    tmp: '512m',
    pids: 256,
    memory: '1g',
  }),
  '-v',
  `${o.stage}:/stage`,
  ...(o.sourceDir === undefined ? [] : ['-v', `${o.sourceDir}:/source:ro`]),
  '-w',
  '/stage',
  '--entrypoint',
  'bun',
  config.image,
  'add',
  '--exact',
  '--ignore-scripts',
  o.sourceDir === undefined ? o.source : '/source',
]

export class LineTooLong extends Error {}

/** 改行までを 1 行にする。改行の来ない出力は、溜める前に上限で断つ（子は信頼しない） */
export async function* boundedLines(
  input: AsyncIterable<Uint8Array>,
  maxBytes: number,
): AsyncGenerator<string> {
  let pending: Uint8Array[] = []
  let size = 0
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk)
    let start = 0
    for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, start)) {
      const part = bytes.subarray(start, i)
      if (size + part.length > maxBytes) throw new LineTooLong()
      yield Buffer.concat([...pending, part])
        .toString('utf8')
        .replace(/\r$/, '')
      pending = []
      size = 0
      start = i + 1
    }
    const rest = bytes.subarray(start)
    size += rest.length
    if (size > maxBytes) throw new LineTooLong()
    if (rest.length > 0) pending.push(rest)
  }
  if (size > 0) yield Buffer.concat(pending).toString('utf8')
}

/** 子の標準入出力と、止めるための 2 つの口 */
export type ConnectorProcess = {
  send(line: string): void
  /** 標準出力の行。プロセスが終わると尽きる */
  readonly lines: AsyncIterable<string>
  readonly exited: Promise<void>
  /** 何度呼んでも、コンテナが消えてから返る */
  kill(): Promise<void>
}

export type ConnectorSandbox = {
  /** `mount` は外から足した Connector の固定の木。Host が pin を確かめた path だけを渡す */
  start(o: { readonly connector: ConnectorRef; readonly mount?: string }): ConnectorProcess
  /** Connector の宣言を、Credential にも Agent のファイルにも届かない環境で取り出す。信頼しない入力として返す */
  declare(connector: ConnectorRef, o?: { readonly mount?: string }): Promise<unknown>
  /** 外から足す Connector の木を、空の置き場に取る。導入の script は走らせない */
  fetch(o: {
    readonly source: string
    readonly stage: string
    readonly sourceDir?: string
  }): Promise<void>
}

const declareLimits = { bytes: 256 * 1024, ms: 60_000 }
const fetchLimits = { ms: 300_000 }

export const dockerConnectorSandbox = (config: ConnectorConfig): ConnectorSandbox => ({
  start: ({ connector, mount }) => {
    const name = `kurumi-connector-${crypto.randomUUID()}`
    const child = spawn(
      'docker',
      connectorRunArgs(config, { name, connector, mode: 'run', ...(mount && { mount }) }),
      {
        env: dockerClientEnv(),
        // 標準エラーは中身を記録せず捨てる（Connector は Agent のファイルや上流の応答を扱う）
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    )
    child.stdin.on('error', () => {})
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()))
    let killing: Promise<void> | undefined
    return {
      send: (line) => void child.stdin.write(`${line}\n`),
      lines: boundedLines(child.stdout, maxLineBytes),
      exited,
      kill: () =>
        (killing ??= (async () => {
          child.stdin.end()
          await execFileAsync('docker', ['rm', '-f', name], { timeout: 60_000 }).catch(() => {})
          child.kill('SIGKILL')
          await exited
        })()),
    }
  },
  fetch: async (o) => {
    const name = `kurumi-connector-fetch-${crypto.randomUUID()}`
    await execFileAsync('docker', connectorFetchArgs(config, { name, ...o }), {
      env: dockerClientEnv(),
      timeout: fetchLimits.ms,
      maxBuffer: 1024 * 1024,
    }).catch(async (e: unknown) => {
      await execFileAsync('docker', ['rm', '-f', name]).catch(() => {})
      throw new Error(
        `cannot fetch ${o.source}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`,
      )
    })
  },
  declare: async (connector, o) => {
    const name = `kurumi-connector-declare-${crypto.randomUUID()}`
    const { stdout } = await execFileAsync(
      'docker',
      connectorRunArgs(config, {
        name,
        connector,
        mode: 'declare',
        ...(o?.mount && { mount: o.mount }),
      }),
      { env: dockerClientEnv(), timeout: declareLimits.ms, maxBuffer: declareLimits.bytes },
    ).catch(async (e: unknown) => {
      await execFileAsync('docker', ['rm', '-f', name]).catch(() => {})
      throw new Error(
        `cannot read the declaration of ${connector.name}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`,
      )
    })
    return JSON.parse(stdout.trim().split('\n').at(-1) ?? 'null') as unknown
  },
})
