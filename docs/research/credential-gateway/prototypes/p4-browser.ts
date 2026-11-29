// PROTOTYPE P4: agent-browser + Chromium behind the relay and gateway. Needs `docker build -t kurumi-proto:browser -f docker/Dockerfile.browser docker`.
//   bun p4-browser.ts > out/p4.txt
import { CANARY, startFakes } from './fakes.ts'
import { startGateway } from './gateway.ts'
import { EXT, GW_PORT, MITM_HOST, certs, cleanup, docker, inAgent, network, section, startRelay, verdict } from './lab.ts'

const IMAGE = 'kurumi-proto:browser'
const fakeLog: Record<string, unknown>[] = []
const gwLog: Record<string, unknown>[] = []
const fakes = startFakes((e) => fakeLog.push(e))
const pki = await certs()
const gw = startGateway({ port: GW_PORT, hostname: '127.0.0.1', mitm: { [MITM_HOST]: { upstream: `http://127.0.0.1:${fakes.httpPort}`, credential: CANARY } }, certs: pki.certs, log: (e) => gwLog.push(e) })
const token = `kcg-${crypto.randomUUID()}`
gw.register(token, 'turn-p4')

const variants: { name: string; env: Record<string, string>; extra: string[] }[] = [
  { name: 'v0 Kurumi flags only (HOME unset)', env: {}, extra: [] },
  { name: 'v1 HOME=/tmp', env: {}, extra: ['-e', 'HOME=/tmp'] },
  { name: 'v2 HOME=/tmp + --no-sandbox', env: { AGENT_BROWSER_ARGS: '--no-sandbox' }, extra: ['-e', 'HOME=/tmp'] },
  { name: 'v3 v2 + AGENT_BROWSER_CA_CERT', env: { AGENT_BROWSER_ARGS: '--no-sandbox', AGENT_BROWSER_CA_CERT: '/etc/kurumi/ca.pem' }, extra: ['-e', 'HOME=/tmp'] },
]

try {
  await cleanup()
  await network(EXT, false)
  await network('kcg-p4', true)
  await startRelay(['kcg-p4'], GW_PORT, ['--sysctl', 'net.ipv4.ip_forward=0'])
  const sizes = (await docker('image', 'inspect', '-f', '{{.Size}}', 'kurumi-agent:sdk-0.3.332', IMAGE)).stdout.split('\n').map(Number)
  section('image size')
  console.log(`base=${sizes[0]} browser=${sizes[1]} delta=${((sizes[1]! - sizes[0]!) / 1e6).toFixed(1)}MB`)
  const results: Record<string, string> = {}
  for (const v of variants) {
    section(v.name)
    fakeLog.length = 0
    gwLog.length = 0
    const r = await inAgent({ network: 'kcg-p4', token, caFile: pki.caFile, image: IMAGE, env: v.env, extra: v.extra }, ['sh', '/proto/p4-in.sh'], 300_000)
    results[v.name] = r.stdout
    console.log(r.stdout.replaceAll(token, '<token>'), r.stderr ? `\nstderr: ${r.stderr.slice(0, 600).replaceAll(token, '<token>')}` : '')
    console.log(`gateway: ${gwLog.map((e) => `${e['kind']}:${e['target'] ?? e['path'] ?? ''}${e['status'] ? `:${e['status']}` : ''}`).join(' ')}`)
    console.log(`upstream: ${JSON.stringify(fakeLog)}`)
  }
  section('verdicts')
  const titleAfter = (out: string, url: string) => out.split(`open ${url}`)[1]?.split('title:\n')[1]?.split('\n')[0]?.trim() ?? '(none)'
  for (const [name, out] of Object.entries(results)) {
    console.log(`${name}: example.com title=${titleAfter(out, 'https://example.com/')} | inject title=${titleAfter(out, `https://${MITM_HOST}/`)}`)
  }
  const v3 = results[variants[3]!.name] ?? ''
  verdict(/Example Domain/.test(titleAfter(v3, 'https://example.com/')) ? 'PASS' : 'FAIL', 'passthrough public HTTPS via agent-browser', titleAfter(v3, 'https://example.com/'))
  verdict(/canary_arrived=true/.test(titleAfter(v3, `https://${MITM_HOST}/`)) ? 'PASS' : 'FAIL', 'MITM host via agent-browser with --ca-cert, canary injected upstream', titleAfter(v3, `https://${MITM_HOST}/`))
} finally {
  await cleanup()
  gw.stop()
  fakes.stop()
}
process.exit(0)
