import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { gatewaySocket } from '@kurumi/agent/sandbox'
import { hostTokenPath } from '@kurumi/host-api'

export { dockerLabel } from '@kurumi/agent/sandbox'

export const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })

const spawnHost = (
  webOrigin: string,
  env: Record<string, string>,
  home: string,
  port: number,
  io: 'ignore' | 'pipe',
) => {
  const deniedHosts = join(home, 'config', 'kurumi', 'denied-hosts')
  mkdirSync(dirname(deniedHosts), { recursive: true })
  if (!existsSync(deniedHosts)) writeFileSync(deniedHosts, '')
  const proc = Bun.spawn(['bun', join(import.meta.dir, '..', 'main.ts')], {
    env: {
      ...process.env,
      ...env,
      KURUMI_HOME: home,
      XDG_CONFIG_HOME: join(home, 'config'),
      KURUMI_HOST_PORT: String(port),
      KURUMI_WEB_ORIGIN: webOrigin,
    },
    stdout: io,
    stderr: io,
  })
  return { proc, deniedHosts }
}

const startHostThatExits = async (
  env: Record<string, string>,
  home: string,
): Promise<{ readonly code: number | null; readonly output: string }> => {
  const { proc } = spawnHost('http://localhost:5173', env, home, await freePort(), 'pipe')
  const timer = setTimeout(() => proc.kill('SIGKILL'), 30_000)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return { code, output: stdout + stderr }
}

/**
 * 本物の Host のプロセスを起こす。`home` を省くと、Host が使うのと同じ実体のパスで一時の Kurumi Home を作る。
 * `stop` は起こしたプロセスだけを止めて Kurumi Home を消し、`kill` は kill -9 で止めて Kurumi Home を残す
 */
export const startHost = async (
  webOrigin = 'http://localhost:5173',
  env: Record<string, string> = {},
  home = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-host-'))),
  captureLogs = false,
) => {
  const port = await freePort()
  const { proc, deniedHosts } = spawnHost(
    webOrigin,
    env,
    home,
    port,
    captureLogs ? 'pipe' : 'ignore',
  )
  let logs = ''
  for (const stream of [proc.stdout, proc.stderr])
    if (stream instanceof ReadableStream)
      void (async () => {
        const decoder = new TextDecoder()
        for await (const chunk of stream) logs += decoder.decode(chunk, { stream: true })
      })()
  const url = `http://127.0.0.1:${port}`
  let token = ''
  for (let i = 0; ; i++) {
    if (existsSync(hostTokenPath(home))) token = readFileSync(hostTokenPath(home), 'utf8')
    const up = await fetch(`${url}/api/status`, {
      headers: { authorization: `Bearer ${token}` },
    }).then(
      (r) => r.ok,
      () => false,
    )
    if (up) break
    if (i > 100) throw new Error('the Host did not start')
    await Bun.sleep(100)
  }
  return {
    home,
    deniedHosts,
    url,
    token,
    logs: () => logs,
    stop: async () => {
      proc.kill('SIGINT')
      await proc.exited
      rmSync(home, { recursive: true, force: true })
    },
    terminate: async () => {
      proc.kill('SIGINT')
      await proc.exited
    },
    kill: async () => {
      proc.kill('SIGKILL')
      await proc.exited
    },
  }
}

/**
 * 偽の `docker` を PATH に置いた Host を起こす。エージェントのコンテナを起こす `docker run -i` は、引数を `claude-args` に 1 行ずつ書き、
 * 起動の間だけ在る Run の `/cfg` の一覧を写し、標準入力が閉じるまで何もせず待つ（Run は終わらない）。Run の中身を確かめる試験は、
 * 同じプロセスの Kurumi と偽の Agent Sandbox（`kurumi.ts`）で書く
 */
export const fakeDocker = () => {
  const bin = mkdtempSync(join(tmpdir(), 'kurumi-fake-docker-'))
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
dir='${bin}'
case "$1 $2" in
"run -i")
  echo "$*" >> "$dir/claude-args"
  name=''; ca=''; gw=''; prev=''
  for a in "$@"; do
    [ "$prev" = --name ] && name="$a"
    prev="$a"
    case "$a" in
    *:/cfg) /bin/ls -A "\${a%:/cfg}" > "$dir/cfg-list";;
    *:/etc/kurumi/ca.pem:ro) ca="\${a%:/etc/kurumi/ca.pem:ro}";;
    *:/run/kurumi:ro) gw="\${a%:/run/kurumi:ro}";;
  esac; done
  printf '%s\n%s\n%s\n' "$HTTPS_PROXY" "$ca" "$gw" > "$dir/agent-$name"
  exec /bin/cat >/dev/null;;
"run --rm") echo '[{"plugin":"github","action":"issue.get","access":"read","description":"Get an issue"},{"plugin":"kurumi","action":"schedules.list","access":"read","description":"List Schedules"}]';;
"ps -aq"|"ps -a"|"rm -f"|"image inspect") exit 0;;
*) exit 1;;
esac
`,
  )
  chmodSync(join(bin, 'docker'), 0o755)
  const env = { PATH: `${bin}:${dirname(process.execPath)}` }
  return {
    bin,
    env,
    // curl の `--unix-socket` はプロキシへの接続に使えない
    agentProxy: async (runId: string) => {
      const [proxy = '', ca = '', gatewaySocketDir = ''] = readFileSync(
        join(bin, `agent-kurumi-${runId}`),
        'utf8',
      ).split('\n')
      const server = createServer((client) => {
        const up = connect(gatewaySocket(gatewaySocketDir))
        const close = () => (client.destroy(), up.destroy())
        for (const s of [client, up]) s.on('error', close).on('close', close)
        client.pipe(up).pipe(client)
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('not listening')
      const { port } = address
      return {
        proxy: proxy.replace(/@[^@]*$/, `@127.0.0.1:${port}`),
        ca,
        close: () => server.close(),
      }
    },
    cfgList: () => readFileSync(join(bin, 'cfg-list'), 'utf8').trim(),
    claudeArgs: () =>
      existsSync(join(bin, 'claude-args'))
        ? readFileSync(join(bin, 'claude-args'), 'utf8').trim().split('\n')
        : [],
    start: (home?: string) => startHost('http://localhost:5173', env, home),
    startThatExits: (home: string) => startHostThatExits(env, home),
    remove: () => rmSync(bin, { recursive: true, force: true }),
  }
}
