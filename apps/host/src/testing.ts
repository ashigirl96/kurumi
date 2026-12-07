import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { hostTokenPath } from '@kurumi/host-api'

export const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })

/**
 * 本物の Host のプロセスを起こす。`home` を省くと一時の Kurumi Home を作る。
 * `stop` は起こしたプロセスだけを止めて Kurumi Home を消し、`kill` は kill -9 で止めて Kurumi Home を残す
 */
export const startHost = async (
  webOrigin = 'http://localhost:5173',
  env: Record<string, string> = {},
  home = mkdtempSync(join(tmpdir(), 'kurumi-host-')),
) => {
  const port = await freePort()
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts')], {
    env: {
      ...process.env,
      ...env,
      KURUMI_HOME: home,
      KURUMI_HOST_PORT: String(port),
      KURUMI_WEB_ORIGIN: webOrigin,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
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
    url,
    token,
    stop: async () => {
      proc.kill('SIGINT')
      await proc.exited
      rmSync(home, { recursive: true, force: true })
    },
    kill: async () => {
      proc.kill('SIGKILL')
      await proc.exited
    },
  }
}

/**
 * 偽の `docker` を PATH に置いた Host を起こす。エージェントのコンテナを起こす `docker run -i` は、引数を `claude-args` に 1 行ずつ書き、
 * Run の `/cfg/settings.json` を写す。`hang` のファイルがあれば標準入力が閉じるまで終わらず、無ければすぐ失敗する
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
  for a in "$@"; do case "$a" in *:/cfg) cfg="\${a%:/cfg}"; /bin/cp "$cfg/settings.json" "$dir/settings.json";; esac; done
  [ -f "$dir/agent-script" ] && PATH=/bin:/usr/bin /bin/sh "$dir/agent-script" "$cfg" "$dir"
  [ -f "$dir/hang" ] && exec /bin/cat >/dev/null
  exit 1;;
"logs "*) echo listening;;
"ps -aq")
  [ -f "$dir/ps-hold" ] && : > "$dir/ps-held"
  while [ -f "$dir/ps-hold" ]; do /bin/sleep 0.05; done
  [ -f "$dir/ps-fails" ] && exit 1
  [ -f "$dir/leftover" ] || exit 0
  ws=$(/bin/cat "$dir/leftover")
  case "$*" in *dev.kurumi.workspace=*) case "$*" in *"dev.kurumi.workspace=$ws"*) ;; *) exit 0;; esac;; esac
  echo "leftover-$ws";;
"rm -f")
  case "$*" in *leftover-*) [ -f "$dir/removable" ] || exit 1; /bin/rm "$dir/leftover";; esac;;
"image inspect"|"network create"|"run -d"|"network connect"|"network rm"|"network prune") exit 0;;
*) exit 1;;
esac
`,
  )
  chmodSync(join(bin, 'docker'), 0o755)
  const env = { PATH: `${bin}:${dirname(process.execPath)}` }
  return {
    bin,
    /** Agent が `/cfg` に書くことの再現 */
    agentScript: (body: string) =>
      writeFileSync(
        join(bin, 'agent-script'),
        `cfg=$1; dir=$2; id=$(basename $(dirname $cfg))
hold() { : > "$dir/started-$id"; while [ ! -f "$dir/go-$id" ]; do /bin/sleep 0.05; done; }
${body}
`,
      ),
    scriptStarted: (runId: string) => existsSync(join(bin, `started-${runId}`)),
    releaseScript: (runId: string) => writeFileSync(join(bin, `go-${runId}`), ''),
    hang: () => writeFileSync(join(bin, 'hang'), ''),
    /** その Workspace の Agent のコンテナが残っていると答え、`allowRemove` までは `docker rm -f` で消せない */
    leftover: (workspaceId: string) => writeFileSync(join(bin, 'leftover'), workspaceId),
    allowRemove: () => writeFileSync(join(bin, 'removable'), ''),
    failPs: (fail = true) =>
      fail ? writeFileSync(join(bin, 'ps-fails'), '') : rmSync(join(bin, 'ps-fails')),
    /** `holdPs(false)` まで `docker ps` を返さない。`psHeld` は、止めた `docker ps` が来たか */
    holdPs: (hold = true) =>
      hold ? writeFileSync(join(bin, 'ps-hold'), '') : rmSync(join(bin, 'ps-hold')),
    psHeld: () => existsSync(join(bin, 'ps-held')),
    claudeArgs: () =>
      existsSync(join(bin, 'claude-args'))
        ? readFileSync(join(bin, 'claude-args'), 'utf8').trim().split('\n')
        : [],
    start: (home?: string) => startHost('http://localhost:5173', env, home),
    remove: () => rmSync(bin, { recursive: true, force: true }),
  }
}
