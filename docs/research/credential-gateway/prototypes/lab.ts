// PROTOTYPE lab helpers: docker networks, the shared relay, agent containers built from Kurumi's real dockerRunArgs, certs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { type DockerConfig, dockerClientEnv, dockerRunArgs } from '../../../../packages/agent-runtime/src/sandbox.ts'

export const here = import.meta.dir
export const outDir = join(here, 'out')
export const runDir = join(outDir, 'run')
export const pkiDir = join(outDir, 'pki')
export const IMAGE = 'kurumi-agent:sdk-0.3.332'
export const LABEL = 'kurumi.proto=cg'
export const EXT = 'kcg-ext'
export const RELAY = 'kcg-relay'
export const RELAY_PORT = 3128
export const GW_PORT = 18780
export const MITM_HOST = 'inject.kurumi.test'
export const user = `${process.getuid!()}:${process.getgid!()}`

export const exec = async (cmd: string[], env?: Record<string, string | undefined>, timeoutMs = 120_000) => {
  const child = Bun.spawn(cmd, { env: (env ?? process.env) as Record<string, string>, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  const timer = setTimeout(() => child.kill(), timeoutMs)
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  clearTimeout(timer)
  return { code, stdout: stdout.trim(), stderr: stderr.trim() }
}
export const docker = (...args: string[]) => exec(['docker', ...args])

export const section = (title: string) => console.log(`\n### ${title}`)
export const verdict = (v: 'PASS' | 'FAIL' | 'INFO', what: string, evidence: string) => console.log(`${v} ${what} :: ${evidence}`)

export const certs = async () => {
  mkdirSync(pkiDir, { recursive: true })
  const ca = join(pkiDir, 'ca.crt')
  if (!existsSync(ca)) {
    const o = (...a: string[]) => exec(['openssl', ...a])
    await o('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '7', '-subj', '/CN=Kurumi Proto CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', join(pkiDir, 'ca.key'), '-out', ca)
    await o('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', `/CN=${MITM_HOST}`, '-keyout', join(pkiDir, 'leaf.key'), '-out', join(pkiDir, 'leaf.csr'))
    await Bun.write(join(pkiDir, 'leaf.ext'), `subjectAltName=DNS:${MITM_HOST}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`)
    await o('x509', '-req', '-in', join(pkiDir, 'leaf.csr'), '-CA', ca, '-CAkey', join(pkiDir, 'ca.key'), '-CAcreateserial', '-days', '7', '-extfile', join(pkiDir, 'leaf.ext'), '-out', join(pkiDir, 'leaf.crt'))
    await exec(['chmod', '644', ...['ca.crt', 'leaf.crt', 'leaf.key'].map((f) => join(pkiDir, f))])
  }
  return {
    caFile: ca,
    certFiles: { [MITM_HOST]: { cert: join(pkiDir, 'leaf.crt'), key: join(pkiDir, 'leaf.key') } },
    certs: { [MITM_HOST]: { cert: readFileSync(join(pkiDir, 'leaf.crt'), 'utf8'), key: readFileSync(join(pkiDir, 'leaf.key'), 'utf8') } },
  }
}

export const cleanup = async () => {
  const ids = (await docker('ps', '-aq', '--filter', `label=${LABEL}`)).stdout.split('\n').filter(Boolean)
  if (ids.length) await docker('rm', '-f', ...ids)
  const nets = (await docker('network', 'ls', '-q', '--filter', `label=${LABEL}`)).stdout.split('\n').filter(Boolean)
  for (const n of nets) await docker('network', 'rm', n)
}

export const network = (name: string, internal: boolean) => docker('network', 'create', ...(internal ? ['--internal'] : []), '--label', LABEL, name)

/** The shared, secret-less relay: one non-internal network plus every turn network, one forwarded port. */
export const startRelay = async (turnNetworks: string[], gwPort = GW_PORT, extra: string[] = []) => {
  await docker('rm', '-f', RELAY)
  const c = await docker('create', '--name', RELAY, '--label', LABEL, '--network', EXT, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--read-only', '--user', user, '--memory', '128m', '--pids-limit', '64', ...extra, '-v', `${here}:/proto:ro`, IMAGE, 'bun', '/proto/relay.ts', `${RELAY_PORT}:host.docker.internal:${gwPort}`)
  if (c.code !== 0) throw new Error(c.stderr)
  for (const n of turnNetworks) await docker('network', 'connect', n, RELAY)
  await docker('start', RELAY)
  for (let i = 0; i < 50; i++) {
    if ((await docker('logs', RELAY)).stdout.includes('listening')) return
    await Bun.sleep(100)
  }
  throw new Error(`relay did not start: ${JSON.stringify(await docker('logs', RELAY))}`)
}

export const ipOn = async (container: string, net: string) =>
  (await docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`, container)).stdout

export const proxyEnv = (token: string) => {
  const url = `http://turn:${token}@${RELAY}:${RELAY_PORT}`
  const ca = '/etc/kurumi/ca.pem'
  return {
    HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
    SSL_CERT_FILE: ca, NODE_EXTRA_CA_CERTS: ca, GIT_SSL_CAINFO: ca, REQUESTS_CA_BUNDLE: ca, NODE_USE_ENV_PROXY: '1',
  }
}

/** docker args for an agent container with Kurumi's real hardening flags; `extra` goes right before the image. */
export const agentRun = (o: { network: string; name?: string; token?: string; caFile?: string; extra?: string[]; image?: string; env?: Record<string, string> }) => {
  const image = o.image ?? IMAGE
  const config: DockerConfig = { image, network: o.network, anthropicBaseUrl: 'http://unused.invalid', user, label: LABEL }
  mkdirSync(runDir, { recursive: true })
  const root = mkdtempSync(join(runDir, 'sess-'))
  mkdirSync(join(root, 'cfg'))
  mkdirSync(join(root, 'work'))
  const turn = { name: o.name ?? `kcg-agent-${crypto.randomUUID().slice(0, 8)}`, configDir: join(root, 'cfg'), workspaceDir: join(root, 'work'), token: 'kurumi-fake-unused' }
  const options = { command: 'claude', args: [], env: {}, signal: new AbortController().signal }
  const args = dockerRunArgs(config, turn, options)
  const at = args.indexOf(image)
  const added = { ...(o.token ? proxyEnv(o.token) : {}), ...o.env }
  return {
    name: turn.name,
    args: [
      ...args.slice(0, at),
      ...Object.keys(added).flatMap((k) => ['-e', k]),
      '-v', `${here}:/proto:ro`,
      ...(o.caFile ? ['-v', `${o.caFile}:/etc/kurumi/ca.pem:ro`] : []),
      ...(o.extra ?? []),
      image,
    ],
    env: { ...process.env, ...dockerClientEnv(config, turn, options), ...added } as Record<string, string>,
  }
}

export const inAgent = async (o: Parameters<typeof agentRun>[0], cmd: string[], timeoutMs = 120_000) => {
  const r = agentRun(o)
  return exec(['docker', ...r.args, ...cmd], r.env, timeoutMs)
}
