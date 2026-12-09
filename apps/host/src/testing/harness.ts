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

import type { Script } from './fake-cli.ts'

export { dockerLabel } from '@kurumi/agent/sandbox'

export const completeLines = (path: string): string[] => {
  for (let i = 0; i < 100; i++) {
    const text = readFileSync(path, 'utf8')
    if (text === '' || text.endsWith('\n')) return text.split('\n').filter((line) => line !== '')
    Bun.sleepSync(10)
  }
  throw new Error(`${path} ends in a partial line`)
}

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
 * 起動の間だけ在る Run の `/cfg` の一覧を写す。`hang` のファイルがあれば標準入力が閉じるまで終わらず、無ければ stream-json を話す偽の Claude Code CLI
 * （`fake-cli.ts`）になる。`fail` のファイルがあれば、CLI を起こさずすぐ exit 1 で終わる。偽の CLI は `script.json` の手順（無ければすべての Message に返事をする）で
 * Message に答え、受け取った user の入力を `received.jsonl` に 1 行ずつ残す
 */
export const fakeDocker = () => {
  const bin = mkdtempSync(join(tmpdir(), 'kurumi-fake-docker-'))
  const fakeCli = join(import.meta.dir, 'fake-cli.ts')
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
dir='${bin}'
case "$1 $2" in
"run -i")
  echo "$*" >> "$dir/claude-args"
  projects=''; name=''; ca=''; gw=''; prev=''
  for a in "$@"; do
    [ "$prev" = --name ] && name="$a"
    prev="$a"
    case "$a" in
    dev.kurumi.home=*) echo "label=$a" > "$dir/home-label";;
    *:/cfg) /bin/ls -A "\${a%:/cfg}" > "$dir/cfg-list";;
    *:/cfg/projects) projects="\${a%:/cfg/projects}";;
    *:/etc/kurumi/ca.pem:ro) ca="\${a%:/etc/kurumi/ca.pem:ro}";;
    *:/run/kurumi:ro) gw="\${a%:/run/kurumi:ro}";;
  esac; done
  printf '%s\n%s\n%s\n' "$HTTPS_PROXY" "$ca" "$gw" > "$dir/agent-$name"
  [ -f "$dir/unreachable" ] && { echo 'kurumi-entry: cannot reach the Credential Gateway at /run/kurumi/gateway.sock: ENOENT' >&2; exit 69; }
  [ -f "$dir/hang" ] && exec /bin/cat >/dev/null
  [ -f "$dir/fail" ] && exit 1
  export FAKE_CLI_DIR="$dir" FAKE_CLI_PROJECTS="$projects" FAKE_CLI_ARGS="$*"
  exec bun '${fakeCli}';;
"run --rm") echo '[{"plugin":"github","action":"issue.get","access":"read","description":"Get an issue"},{"plugin":"kurumi","action":"schedules.list","access":"read","description":"List Schedules"}]';;
"ps -aq"|"ps -a")
  [ -f "$dir/ps-hold" ] && : > "$dir/ps-held"
  while [ -f "$dir/ps-hold" ]; do /bin/sleep 0.05; done
  [ -f "$dir/ps-fails" ] && exit 1
  [ -f "$dir/leftover" ] || exit 0
  sid=$(/bin/cat "$dir/leftover")
  label=$(/bin/cat "$dir/home-label")
  same=''
  for a in "$@"; do [ "$a" = "$label" ] && same=1; done
  [ -n "$same" ] || exit 0
  case "$*" in *dev.kurumi.session=*) case "$*" in *"dev.kurumi.session=$sid"*) ;; *) exit 0;; esac;; esac
  if [ "$2" = -aq ]; then echo "leftover-$sid"; else echo "$sid"; fi;;
"rm -f")
  [ -f "$dir/rm-hold" ] && : > "$dir/rm-held"
  while [ -f "$dir/rm-hold" ]; do /bin/sleep 0.05; done
  [ -f "$dir/rm-fails" ] && exit 1
  case "$*" in *leftover-*) [ -f "$dir/removable" ] || exit 1; /bin/rm "$dir/leftover";; esac;;
"image inspect")
  [ -f "$dir/image-hold" ] && : > "$dir/image-held"
  while [ -f "$dir/image-hold" ]; do /bin/sleep 0.05; done;;
*) exit 1;;
esac
`,
  )
  chmodSync(join(bin, 'docker'), 0o755)
  const env = { PATH: `${bin}:${dirname(process.execPath)}` }
  return {
    bin,
    env,
    hang: () => writeFileSync(join(bin, 'hang'), ''),
    failToReachGateway: (fail = true) =>
      fail ? writeFileSync(join(bin, 'unreachable'), '') : rmSync(join(bin, 'unreachable')),
    failToStart: (fail = true) =>
      fail ? writeFileSync(join(bin, 'fail'), '') : rmSync(join(bin, 'fail')),
    script: (script: Script) => writeFileSync(join(bin, 'script.json'), JSON.stringify(script)),
    terminated: () => existsSync(join(bin, 'terminated')),
    reached: (name: string) => existsSync(join(bin, `${name}.reached`)),
    release: (name: string) => writeFileSync(join(bin, `${name}.go`), ''),
    interrupts: (): { readonly cancelQueued: boolean }[] =>
      existsSync(join(bin, 'interrupts.jsonl'))
        ? completeLines(join(bin, 'interrupts.jsonl')).map((line) => ({
            cancelQueued: JSON.parse(line).cancel_queued === true,
          }))
        : [],
    received: (): {
      readonly uuid: string
      readonly text: string
      readonly priority: string | undefined
    }[] =>
      existsSync(join(bin, 'received.jsonl'))
        ? completeLines(join(bin, 'received.jsonl')).map((line) => {
            const m = JSON.parse(line)
            const { content } = m.message
            return {
              uuid: m.uuid,
              priority: m.priority,
              text:
                typeof content === 'string'
                  ? content
                  : content.map((b: { text: string }) => b.text).join(''),
            }
          })
        : [],
    /**
     * その Session の Agent のコンテナが残っていると答え、`allowRemove` までは `docker rm -f` で消せない。
     * 本物と同じく、Kurumi Home の名札は最後の Run に付けた文字列と完全に一致するときだけ合う
     */
    leftover: (sessionId: string) => writeFileSync(join(bin, 'leftover'), sessionId),
    allowRemove: () => writeFileSync(join(bin, 'removable'), ''),
    failPs: (fail = true) =>
      fail
        ? writeFileSync(join(bin, 'ps-fails'), '')
        : rmSync(join(bin, 'ps-fails'), { force: true }),
    /** `docker rm -f` が失敗する。Run のコンテナを消せたと確かめられない */
    failRemove: (fail = true) =>
      fail
        ? writeFileSync(join(bin, 'rm-fails'), '')
        : rmSync(join(bin, 'rm-fails'), { force: true }),
    /** `holdRemove(false)` まで `docker rm -f` を返さない。`removeHeld` は、止めた `docker rm -f` が来たか */
    holdRemove: (hold = true) => {
      rmSync(join(bin, 'rm-held'), { force: true })
      if (hold) writeFileSync(join(bin, 'rm-hold'), '')
      else rmSync(join(bin, 'rm-hold'), { force: true })
    },
    removeHeld: () => existsSync(join(bin, 'rm-held')),
    holdImage: (hold = true) => {
      rmSync(join(bin, 'image-held'), { force: true })
      if (hold) writeFileSync(join(bin, 'image-hold'), '')
      else rmSync(join(bin, 'image-hold'), { force: true })
    },
    imageHeld: () => existsSync(join(bin, 'image-held')),
    /** `holdPs(false)` まで `docker ps` を返さない。`psHeld` は、止めた `docker ps` が来たか */
    holdPs: (hold = true) =>
      hold
        ? writeFileSync(join(bin, 'ps-hold'), '')
        : rmSync(join(bin, 'ps-hold'), { force: true }),
    psHeld: () => existsSync(join(bin, 'ps-held')),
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
