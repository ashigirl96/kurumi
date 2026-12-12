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
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { hostTokenPath } from '@kurumi/host-api'

export { dockerLabel } from '@kurumi/agent/sandbox'
export { defaultAgentHome } from './default-agent.ts'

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
  port?: number,
): Promise<{ readonly code: number | null; readonly output: string }> => {
  const { proc } = spawnHost('http://localhost:5173', env, home, port ?? (await freePort()), 'pipe')
  const timer = setTimeout(() => proc.kill('SIGKILL'), 20_000)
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
) => {
  const port = await freePort()
  const { proc, deniedHosts } = spawnHost(webOrigin, env, home, port, 'ignore')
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

export const fakeDocker = () => {
  const bin = mkdtempSync(join(tmpdir(), 'kurumi-fake-docker-'))
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
dir='${bin}'
case "$1 $2" in
"run -i")
  PATH="$PATH:/bin:/usr/bin"
  m="$dir/materials/$(cat "$dir/claude-args" 2>/dev/null | wc -l | tr -d ' ')"
  mkdir -p "$m"
  for a in "$@"; do
    case "$a" in
    *:/home/kurumi/.codemode:ro) cp "\${a%:/home/kurumi/.codemode:ro}/config.json" "$m/config.json";;
    *:/etc/claude-code/.claude/rules/kurumi-actions.md:ro) cp "\${a%:/etc/claude-code/.claude/rules/kurumi-actions.md:ro}" "$m/guide.md";;
    esac
  done
  echo "$*" >> "$dir/claude-args"
  exec /bin/cat >/dev/null;;
"run --rm") echo '[{"plugin":"github","action":"issue.get","access":"read","description":"Get an issue"},{"plugin":"kurumi","action":"schedules.list","access":"read","description":"List Schedules"}]';;
"run -it")
  echo "$*" >> "$dir/shell-args"
  PATH="$PATH:/bin:/usr/bin"
  exec /bin/sh;;
"rm -f")
  echo "$*" >> "$dir/rm-args"
  [ -e "$dir/rm-fails" ] && exit 1
  exit 0;;
"image inspect")
  echo x >> "$dir/image-inspects"
  while [ -e "$dir/hold-image" ]; do sleep 0.05; done
  exit 0;;
"ps -aq"|"ps -a") exit 0;;
*) exit 1;;
esac
`,
  )
  chmodSync(join(bin, 'docker'), 0o755)
  const env = { PATH: `${bin}:${dirname(process.execPath)}` }
  return {
    bin,
    env,
    claudeArgs: () =>
      existsSync(join(bin, 'claude-args'))
        ? readFileSync(join(bin, 'claude-args'), 'utf8').trim().split('\n')
        : [],
    /** `docker run` の時点で写した、Run の Codemode の設定（`config`）と Action の案内（`guide`）。Run が終わると Host が置き場を消すため */
    materialsOf: (index: number) => {
      const dir = join(bin, 'materials', String(index))
      const guide = join(dir, 'guide.md')
      return {
        config: JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')),
        guide: existsSync(guide) ? readFileSync(guide, 'utf8') : undefined,
      }
    },
    shellArgs: () =>
      existsSync(join(bin, 'shell-args'))
        ? readFileSync(join(bin, 'shell-args'), 'utf8').trim().split('\n')
        : [],
    removed: () =>
      existsSync(join(bin, 'rm-args'))
        ? readFileSync(join(bin, 'rm-args'), 'utf8')
            .trim()
            .split('\n')
            .map((l) => l.replace('rm -f ', ''))
        : [],
    /** `release` まで、イメージの確認（Run と Shell の準備の途中）を止める。止まった確認の数は `imageChecks` */
    holdImage: () => {
      writeFileSync(join(bin, 'hold-image'), '')
      return () => rmSync(join(bin, 'hold-image'), { force: true })
    },
    imageChecks: () =>
      existsSync(join(bin, 'image-inspects'))
        ? readFileSync(join(bin, 'image-inspects'), 'utf8').trim().split('\n').length
        : 0,
    /** 以後の `docker rm -f` は失敗する */
    failRemoval: () => writeFileSync(join(bin, 'rm-fails'), ''),
    start: (home?: string) => startHost('http://localhost:5173', env, home),
    startThatExits: (home: string, port?: number) => startHostThatExits(env, home, port),
    remove: () => rmSync(bin, { recursive: true, force: true }),
  }
}
