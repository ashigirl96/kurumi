import {
  chmodSync,
  existsSync,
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

export const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })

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
 * 起動の間だけ在る Run の `/cfg` の一覧を写す。`probe` のファイルがあれば api.github.com:443 へ要求を送り、`hang` のファイルがあれば標準入力が閉じるまで終わらず、無ければすぐ失敗する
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
  for a in "$@"; do case "$a" in
    dev.kurumi.home=*) echo "label=$a" > "$dir/home-label";;
    *:/cfg) /bin/ls -A "\${a%:/cfg}" > "$dir/cfg-list";;
  esac; done
  if [ -f "$dir/probe" ]; then
    port=$(/usr/bin/sed -n 's/.*connect(\\([0-9]*\\),.*/\\1/p' "$dir/relay-args" | /usr/bin/head -1)
    token=\${https_proxy#http://kurumi:}; token=\${token%%@*}
    /usr/bin/curl -sk -m 5 -x "http://kurumi:$token@127.0.0.1:$port" https://api.github.com/ >/dev/null 2>&1
  fi
  [ -f "$dir/hang" ] && exec /bin/cat >/dev/null
  exit 1;;
"run --rm") echo '[{"plugin":"github","action":"issue.get","access":"read","description":"Get an issue"}]';;
"logs "*) echo listening;;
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
  case "$*" in *leftover-*) [ -f "$dir/removable" ] || exit 1; /bin/rm "$dir/leftover";; esac;;
"run -d") echo "$*" > "$dir/relay-args"; exit 0;;
"image inspect"|"network create"|"network connect"|"network rm"|"network prune") exit 0;;
*) exit 1;;
esac
`,
  )
  chmodSync(join(bin, 'docker'), 0o755)
  const env = { PATH: `${bin}:${dirname(process.execPath)}` }
  return {
    bin,
    hang: () => writeFileSync(join(bin, 'hang'), ''),
    /** コンテナの代わりに、Credential Gateway の経由で api.github.com:443 へ 1 度だけ要求を送る */
    probe: () => writeFileSync(join(bin, 'probe'), ''),
    /**
     * その Session の Agent のコンテナが残っていると答え、`allowRemove` までは `docker rm -f` で消せない。
     * 本物と同じく、Kurumi Home の名札は最後の Run に付けた文字列と完全に一致するときだけ合う
     */
    leftover: (sessionId: string) => writeFileSync(join(bin, 'leftover'), sessionId),
    allowRemove: () => writeFileSync(join(bin, 'removable'), ''),
    failPs: (fail = true) =>
      fail ? writeFileSync(join(bin, 'ps-fails'), '') : rmSync(join(bin, 'ps-fails')),
    /** `holdPs(false)` まで `docker ps` を返さない。`psHeld` は、止めた `docker ps` が来たか */
    holdPs: (hold = true) =>
      hold ? writeFileSync(join(bin, 'ps-hold'), '') : rmSync(join(bin, 'ps-hold')),
    psHeld: () => existsSync(join(bin, 'ps-held')),
    cfgList: () => readFileSync(join(bin, 'cfg-list'), 'utf8').trim(),
    claudeArgs: () =>
      existsSync(join(bin, 'claude-args'))
        ? readFileSync(join(bin, 'claude-args'), 'utf8').trim().split('\n')
        : [],
    start: (home?: string) => startHost('http://localhost:5173', env, home),
    remove: () => rmSync(bin, { recursive: true, force: true }),
  }
}
