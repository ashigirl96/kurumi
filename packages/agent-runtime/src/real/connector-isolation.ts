// Connector Sandbox の隔離の確認。`isolation-check.ts` が、Agent Sandbox の確認の後に流す。
// 本物の Docker と、本物の `codemode.ts`（同梱の `github`）を使い、上流だけを偽物にする。
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { toRoute } from '@kurumi/connections/declaration'
import type { Connection, ConnectorRef } from '@kurumi/connections/model'
import { type EntranceHandler, ownerKey } from '@kurumi/credential-gateway/request'
import { type SeenRequest, fakeUpstream } from '@kurumi/credential-gateway/testing'
import { Effect } from 'effect'

import {
  type ConnectorConfig,
  connectorRunArgs,
  dockerConnectorSandbox,
} from '../sandbox/connector-sandbox.ts'
import { makeConnectors } from '../sandbox/connectors.ts'

const connectorId = 'c-connector-check'
const ref: ConnectorRef = { name: 'github', origin: 'shipped' }
/** 偽の上流に付く Credential。本物の上流に通すときは `prepareConnectorCheck` の `credential` が代わる */
const secret = `connector-check-secret-${crypto.randomUUID()}`

type Exec = (
  cmd: string[],
  env?: Record<string, string | undefined>,
  timeoutMs?: number,
) => Promise<{ code: number; stdout: string; stderr: string }>

type Record_ = (
  verdict: 'PASS' | 'FAIL' | 'INFO',
  id: string,
  what: string,
  observed: string,
) => void

/** stack を作る前に呼ぶ。本物の宣言の取り出しから Connection を作り、入口と偽の上流を用意する */
export const prepareConnectorCheck = async (
  config: () => ConnectorConfig,
  options: { readonly credential?: string } = {},
) => {
  const upstream = fakeUpstream(() => Response.json({ full_name: 'o/r' }))
  const declared = await dockerConnectorSandbox({
    ...config(),
    label: 'kurumi.connector-check-declare',
  }).declare(ref)
  const candidate = toRoute(ref, declared)
  if (!candidate.ok)
    throw new Error(`the bundled github declaration was refused: ${candidate.reason}`)
  const connection: Connection = {
    id: connectorId,
    name: 'inbox',
    service: 'api.github.com',
    account: null,
    model: false,
    state: 'usable',
    destinations: candidate.destinations,
    routes: { connector: candidate.route },
    verify: null,
  }
  const connectors = makeConnectors(dockerConnectorSandbox(config()))
  const entrance: EntranceHandler = async (ctx, req, res) => {
    const text = await new Promise<string>((resolve) => {
      let received = ''
      req.on('data', (chunk) => void (received += chunk))
      req.on('end', () => resolve(received))
    })
    const body: { action: string; input: unknown } = JSON.parse(text)
    const opened = await Effect.runPromise(
      ctx
        .openCall({ connectionId: connectorId, connector: ref, action: body.action })
        .pipe(Effect.result),
    )
    if (opened._tag === 'Failure') {
      res.end(JSON.stringify({ ok: false, error: opened.failure }))
      return
    }
    const call = opened.success
    const outcome = await connectors.call(
      { owner: ownerKey(ctx.turn), connectionId: connectorId, connector: ref },
      ctx.scope,
      { id: call.id, action: body.action, input: body.input },
      (raw) => Effect.runPromise(call.submit(raw)),
    )
    const requests = await Effect.runPromise(call.seen)
    await Effect.runPromise(call.close)
    res.end(
      JSON.stringify(
        outcome.kind === 'done' && outcome.ok
          ? { ok: true, value: outcome.value, requests }
          : { ok: false, outcome, requests },
      ),
    )
  }
  const upstreams: Record<string, string> =
    options.credential === undefined ? { 'api.github.com:443': upstream.origin } : {}
  return {
    upstream,
    entrance,
    // 本物の Credential のときは、上流を差し替えず、本物の api.github.com へ送る
    upstreams,
    seed: {
      connections: [connection],
      credentials: { [connectorId]: { value: options.credential ?? secret } },
      assignments: [{ agent: 'real', connectionId: connectorId }],
    },
  }
}

const proxyName = /proxy/i
const secretName = /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|SSL|CERT|CA_|KURUMI|CLAUDE|GH_|GITHUB/i

/** `-e` の `NAME=値` の名前だけ */
const envNames = (env: readonly string[]) => env.map((e) => e.split('=')[0] ?? '')

type Deps = {
  readonly exec: Exec
  readonly docker: (...args: string[]) => ReturnType<Exec>
  readonly dockerOk: (...args: string[]) => Promise<string>
  readonly record: Record_
  readonly expectTrue: (ok: boolean, id: string, what: string, observed: string) => void
  readonly config: ConnectorConfig
  readonly gatewayPort: number
  readonly register: (token: string, turnId: number) => Promise<void>
  readonly revoke: (token: string) => Promise<void>
  /** Agent Sandbox の中で走らせる。token は登録した Turn のもの */
  readonly inAgent: (command: string[]) => ReturnType<Exec>
  readonly upstream: { readonly requests: SeenRequest[] }
}

const callThrough = async (d: Deps, token: string, action: string, input: unknown) => {
  const response = await fetch('http://kurumi.invalid/v1/call', {
    method: 'POST',
    body: JSON.stringify({ action, input }),
    proxy: `http://kurumi:${token}@127.0.0.1:${d.gatewayPort}`,
  })
  const out: { ok: boolean; value?: unknown; requests?: unknown } = JSON.parse(
    await response.text(),
  )
  return out
}

const alive = async (d: Deps) =>
  (
    await d.dockerOk(
      'ps',
      '-q',
      '--filter',
      `label=${d.config.label}`,
      '--filter',
      'name=kurumi-connector-',
    )
  )
    .split('\n')
    .filter(Boolean)

export const connectorSandboxChecks = async (d: Deps) => {
  const prefix = (
    mode: 'run' | 'declare',
    env: Record<string, string | undefined> = process.env,
  ) => {
    const args = connectorRunArgs(d.config, {
      name: `kurumi-connector-check-${crypto.randomUUID()}`,
      connector: ref,
      mode,
    })
    return { args: args.slice(0, args.indexOf(d.config.image) + 1), env }
  }
  const inConnector = (
    script: string,
    mode: 'run' | 'declare' = 'run',
    env?: Record<string, string | undefined>,
  ) => {
    const p = prefix(mode, env)
    return d.exec(['docker', ...p.args, 'sh', '-c', script], p.env)
  }

  // 1. ネットワーク
  const dev = await inConnector(
    'for i in /sys/class/net/*/; do echo "$(basename $i) $(cat $i/operstate)"; done',
  )
  const up = dev.stdout.split('\n').filter((l) => !l.endsWith(' down'))
  d.expectTrue(
    up.length === 1 && up[0]?.startsWith('lo ') === true,
    'C1a',
    'Connector Sandbox で up のネットワークの口は lo だけ（カーネルの tunl0 などは down）',
    dev.stdout || dev.stderr,
  )
  const names = await inConnector(
    'getent hosts example.com; getent hosts host.docker.internal; getent hosts kurumi-iso-relay; echo done',
  )
  d.expectTrue(
    names.stdout === 'done',
    'C1b',
    '外の名前・host.docker.internal・中継の名前が解決されない',
    names.stdout || names.stderr,
  )
  const reach = await inConnector(
    `bun -e "for (const u of ['https://1.1.1.1/', 'http://host.docker.internal/', 'http://127.0.0.1:${d.gatewayPort}/']) { try { await fetch(u, { signal: AbortSignal.timeout(3000) }); console.log('reached ' + u) } catch { console.log('blocked ' + u) } }"`,
  )
  d.expectTrue(
    !reach.stdout.includes('reached'),
    'C1c',
    '外の IP・host.docker.internal・ホストの Credential Gateway の port に届かない',
    reach.stdout || reach.stderr,
  )

  // 2. mount と環境（宣言の取り出しも同じ引数）。docker の client の設定 `proxies` に偽の値を入れる
  const fakeConfig = mkdtempSync(join(tmpdir(), 'kurumi-docker-config-'))
  const realConfig = process.env['DOCKER_CONFIG'] ?? join(homedir(), '.docker')
  const base = existsSync(join(realConfig, 'config.json'))
    ? JSON.parse(readFileSync(join(realConfig, 'config.json'), 'utf8'))
    : {}
  writeFileSync(
    join(fakeConfig, 'config.json'),
    JSON.stringify({
      ...base,
      proxies: {
        default: {
          httpProxy: 'http://fake-proxy.invalid:1',
          httpsProxy: 'http://fake-proxy.invalid:1',
          noProxy: 'fake',
        },
      },
    }),
  )
  if (existsSync(join(realConfig, 'contexts')))
    cpSync(join(realConfig, 'contexts'), join(fakeConfig, 'contexts'), { recursive: true })
  const withProxies = { ...process.env, DOCKER_CONFIG: fakeConfig }
  const control = await d.exec(['docker', 'run', '--rm', d.config.image, 'env'], withProxies)
  d.record(
    'INFO',
    'C2a',
    '対照: 名前を `-e` に書かない run は、client の `proxies` の値を環境に受ける',
    control.stdout
      .split('\n')
      .filter((l) => proxyName.test(l))
      .join(' / ') || '(受けなかった)',
  )
  for (const mode of ['run', 'declare'] as const) {
    const env = await inConnector('env', mode, withProxies)
    const listed = env.stdout.split('\n')
    const bad = envNames(listed).filter((n) => proxyName.test(n) || secretName.test(n))
    d.expectTrue(
      env.code === 0 && bad.length === 0 && listed.includes('HOME=/tmp'),
      mode === 'run' ? 'C2b' : 'C2c',
      `${mode === 'run' ? '実行' : '宣言の取り出し'}の sandbox の環境に、client の proxies の値も、プロキシ・CA・トークンの変数も入らない`,
      `名前: ${envNames(listed).join(',')}${bad.length > 0 ? `  混ざった: ${bad.join(',')}` : ''}`,
    )
  }

  // 3. 起こした sandbox（Turn の呼び出しと同じ道）の mount・ネットワーク・硬化
  const token = 'kurumi-fake-connector-check-1'
  await d.register(token, 101)
  const first = await callThrough(d, token, 'github.repository.get', { owner: 'o', repo: 'r' })
  d.expectTrue(
    first.ok && d.upstream.requests.length === 1,
    'C3a',
    '本物の codemode.ts が同梱の github の読み取りの Action を呼び、偽の上流に要求が 1 回届く',
    JSON.stringify({ ok: first.ok, requests: d.upstream.requests.length, value: first.value }),
  )
  const seenAtUpstream = d.upstream.requests[0]
  d.expectTrue(
    seenAtUpstream?.path === '/repos/o/r' &&
      seenAtUpstream.headers['authorization'] === `Bearer ${secret}` &&
      seenAtUpstream.headers['user-agent'] === 'kurumi',
    'C3b',
    '上流に届いた要求は Host が組み立てたもので、Credential が付いている',
    `${seenAtUpstream?.method} ${seenAtUpstream?.path} authorization=${seenAtUpstream?.headers['authorization'] === `Bearer ${secret}` ? '付いている' : (seenAtUpstream?.headers['authorization'] ?? 'なし')}`,
  )
  const [container] = await alive(d)
  if (container === undefined) {
    d.expectTrue(
      false,
      'C3c',
      'Turn の間は Connector Sandbox が 1 つ生きている',
      '生きているコンテナが無い',
    )
    return
  }
  const inspect = JSON.parse(await d.dockerOk('inspect', '--format', '{{json .}}', container))
  d.expectTrue(
    inspect.Mounts.length === 0 && Object.keys(inspect.NetworkSettings.Networks).join() === 'none',
    'C3c',
    '同梱の Connector の sandbox は mount が 0 個で、ネットワークは none だけ',
    `mount ${inspect.Mounts.length} 個、ネットワーク ${Object.keys(inspect.NetworkSettings.Networks).join(',')}`,
  )
  // `docker inspect` は `-e NAME`（値なし）を名前だけの行で出すが、プロセスの環境には入らない。実際の環境は exec で読む
  const inside = (await d.dockerOk('exec', container, 'env')).split('\n')
  d.expectTrue(
    !inside.some((e) => e.includes(secret)) &&
      envNames(inside).every((n) => !proxyName.test(n) && !secretName.test(n)),
    'C3d',
    'sandbox の環境に、Credential の値もプロキシ・CA・トークンの変数も無い',
    envNames(inside).join(','),
  )
  const hardening = await d.dockerOk(
    'exec',
    container,
    'sh',
    '-c',
    'grep -E "CapEff|NoNewPrivs" /proc/self/status; touch /x 2>&1 || true; echo x > /tmp/marker',
  )
  d.expectTrue(
    /CapEff:\s+0+\b/.test(hardening) &&
      /NoNewPrivs:\s+1/.test(hardening) &&
      hardening.includes('Read-only file system'),
    'C3e',
    'capability が空、no-new-privileges が有効、ルートは読み取り専用',
    hardening.replaceAll('\n', ' '),
  )
  const leaked = await d.dockerOk(
    'exec',
    container,
    'sh',
    '-c',
    `cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n'; grep -r '${secret}' /tmp /opt/connector --exclude-dir=node_modules -l 2>/dev/null; true`,
  )
  d.expectTrue(
    !leaked.includes(secret),
    'C3f',
    'sandbox の全プロセスの環境と /tmp に、Credential の値が無い',
    leaked ? '見つかった' : '無い',
  )

  // 4. Agent Sandbox から届かない、1 つのシェルから 2 回呼べる
  const name = (await d.dockerOk('inspect', '--format', '{{.Name}}', container)).replace(/^\//, '')
  const fromAgent = await d.inAgent([
    'sh',
    '-c',
    `getent hosts ${name} || echo unresolved; timeout 3 bash -c 'exec 3<>/dev/tcp/${name}/80' 2>&1 || echo unreachable`,
  ])
  d.expectTrue(
    fromAgent.stdout.includes('unresolved') && fromAgent.stdout.includes('unreachable'),
    'C4a',
    'Agent Sandbox から Connector Sandbox の名前は引けず、届かない',
    fromAgent.stdout || fromAgent.stderr,
  )
  // 5. Turn が終わると消え、次の Turn に何も残らない
  d.expectTrue(
    (await alive(d)).length === 1,
    'C5a',
    '呼び出しの間、Turn ごとに Connector Sandbox は 1 つ',
    `${(await alive(d)).length} 個`,
  )
  await d.revoke(token)
  const gone = await alive(d)
  d.expectTrue(
    gone.length === 0,
    'C5b',
    'Turn の `revoke` の後で Connector Sandbox のコンテナが消える',
    `残り ${gone.length} 個`,
  )
  const next = 'kurumi-fake-connector-check-2'
  await d.register(next, 102)
  await callThrough(d, next, 'github.repository.get', { owner: 'o', repo: 'r' })
  const [again] = await alive(d)
  const fresh =
    again === undefined
      ? ''
      : await d.dockerOk('exec', again, 'sh', '-c', 'ls /tmp/marker 2>&1; true')
  d.expectTrue(
    again !== undefined && again !== container && fresh.includes('No such file'),
    'C5c',
    '次の Turn は新しい Connector Sandbox で、前の /tmp は残っていない',
    fresh.trim() || 'コンテナが無い',
  )
  await d.revoke(next)

  const before = d.upstream.requests.length
  const twice = await d.inAgent([
    'sh',
    '-c',
    `kurumi-action call inbox github.repository.get '{"owner":"o","repo":"r"}' && kurumi-action call inbox github.repository.get '{"owner":"o","repo":"r2"}'`,
  ])
  const answers = twice.stdout.split('\n').filter(Boolean)
  d.expectTrue(
    twice.code === 0 && answers.length === 2 && d.upstream.requests.length === before + 2,
    'C4b',
    '1 つのシェルから kurumi-action call を 2 回呼ぶと、上流に要求が 2 回届く（Agent は Codemode なしで呼ぶ）',
    `終了コード ${twice.code}、答え ${answers.length} 行、上流の増え ${d.upstream.requests.length - before}。${twice.stderr.slice(0, 200)}`,
  )
}
