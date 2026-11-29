// PROTOTYPE P3: turn-token revocation and gateway SIGKILL, against established tunnel + MITM stream.
//   bun p3-revoke.ts > out/p3.txt
import { join } from 'node:path'

import { CANARY, startFakes } from './fakes.ts'
import { startGateway } from './gateway.ts'
import { EXT, GW_PORT, MITM_HOST, RELAY, agentRun, certs, cleanup, docker, here, network, section, startRelay, verdict } from './lab.ts'

const fakeEvents: { at: number; e: Record<string, unknown> }[] = []
const fakes = startFakes((e) => fakeEvents.push({ at: performance.now(), e }))
const pki = await certs()
const mitm = { [MITM_HOST]: { upstream: `http://127.0.0.1:${fakes.httpPort}`, credential: CANARY } }
const resolve = { 'slow.kurumi.test:9000': `127.0.0.1:${fakes.slowPort()}` }

/** Starts the client container and resolves once both connections have streamed 3 chunks. */
const runClient = async (token: string) => {
  const r = agentRun({ network: 'kcg-p3', token, caFile: pki.caFile })
  const child = Bun.spawn(['docker', ...r.args, 'bun', '/proto/p3-client.ts'], { env: r.env, stdout: 'pipe', stderr: 'inherit', stdin: 'ignore' })
  const lines: { at: number; line: string }[] = []
  let ready!: () => void
  const readyP = new Promise<void>((res) => (ready = res))
  const reading = (async () => {
    let buf = ''
    for await (const chunk of child.stdout) {
      const at = performance.now()
      buf += new TextDecoder().decode(chunk)
      const parts = buf.split('\n')
      buf = parts.pop()!
      for (const line of parts) lines.push({ at, line })
      const count = (p: string) => lines.filter((l) => l.line.startsWith(p)).length
      if (count('tunnel-data') >= 3 && count('stream-data') >= 3) ready()
    }
  })()
  return { lines, ready: readyP, done: Promise.all([reading, child.exited]) }
}

const report = async (tag: string, client: Awaited<ReturnType<typeof runClient>>, t0: number) => {
  await client.done
  const rel = (at: number) => `${(at - t0).toFixed(1)}ms`
  for (const l of client.lines) console.log(`${rel(l.at).padStart(10)} ${l.line}`)
  for (const f of fakeEvents.filter((f) => f.at > t0 - 1)) console.log(`${rel(f.at).padStart(10)} [upstream] ${JSON.stringify(f.e)}`)
  const find = (p: string) => client.lines.find((l) => l.line.startsWith(p))
  const after = client.lines.filter((l) => l.at > t0 && /-data/.test(l.line)).length
  return { rel, find, after, tag }
}

try {
  await cleanup()
  await network(EXT, false)
  await network('kcg-p3', true)
  await startRelay(['kcg-p3'], GW_PORT, ['--sysctl', 'net.ipv4.ip_forward=0'])

  section('P3a revoke the turn token (gateway in this process)')
  const gwLog: Record<string, unknown>[] = []
  const gw = startGateway({ port: GW_PORT, hostname: '127.0.0.1', mitm, certs: pki.certs, resolve, log: (e) => gwLog.push(e) })
  const tokenA = `kcg-${crypto.randomUUID()}`
  gw.register(tokenA, 'turn-p3a')
  const a = await runClient(tokenA)
  await a.ready
  const tRevoke = performance.now()
  const destroyed = gw.revoke(tokenA)
  const ra = await report('revoke', a, tRevoke)
  for (const e of gwLog) console.log(`[gateway] ${JSON.stringify(e).replaceAll(tokenA, '<token>')}`)
  const tc = ra.find('tunnel-closed'), sc = ra.find('stream-closed'), nc = ra.find('new-connect'), nf = ra.find('new-fetch')
  verdict(tc && sc ? 'PASS' : 'FAIL', 'revoke closes established tunnel and MITM stream', `revoke() destroyed ${destroyed} sockets; tunnel-closed at ${tc ? ra.rel(tc.at) : '-'}, ${sc?.line} at ${sc ? ra.rel(sc.at) : '-'} after revoke`)
  verdict(ra.after <= 1 ? 'PASS' : 'FAIL', 'no data after revoke', `${ra.after} data lines arrived after revoke (one may be in flight at the instant of revoke)`)
  verdict(/407/.test(nc?.line ?? '') ? 'PASS' : 'FAIL', 'new CONNECT after revoke gets 407', `${nc?.line} | ${nf?.line}`)
  gw.stop()

  section('P3b SIGKILL the gateway process (gateway as a child process)')
  const tokenB = `kcg-${crypto.randomUUID()}`
  const child = Bun.spawn(['bun', join(here, 'gateway.ts')], {
    env: { ...process.env, GW_OPTS: JSON.stringify({ port: GW_PORT, hostname: '127.0.0.1', mitm, resolve, certFiles: pki.certFiles, tokens: { [tokenB]: 'turn-p3b' } }) },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const reader = child.stdout.getReader()
  let childOut = ''
  while (!childOut.includes('READY')) childOut += new TextDecoder().decode((await reader.read()).value)
  const b = await runClient(tokenB)
  await b.ready
  const tKill = performance.now()
  child.kill('SIGKILL')
  const rb = await report('sigkill', b, tKill)
  const relayState = (await docker('inspect', '-f', '{{.State.Status}}', RELAY)).stdout
  const tc2 = rb.find('tunnel-closed'), sc2 = rb.find('stream-closed'), nc2 = rb.find('new-connect'), nf2 = rb.find('new-fetch')
  verdict(tc2 && sc2 ? 'PASS' : 'FAIL', 'gateway SIGKILL drops established tunnel and MITM stream', `tunnel-closed at ${tc2 ? rb.rel(tc2.at) : '-'}, ${sc2?.line} at ${sc2 ? rb.rel(sc2.at) : '-'} after kill`)
  verdict(rb.after <= 1 ? 'PASS' : 'FAIL', 'nothing keeps flowing after kill', `${rb.after} data lines after kill`)
  verdict(!/200/.test(nc2?.line ?? '200') && /error/.test(nf2?.line ?? '') ? 'PASS' : 'FAIL', 'new connections fail while relay stays up', `relay=${relayState}; ${nc2?.line} | ${nf2?.line}`)
} finally {
  await cleanup()
  fakes.stop()
}
process.exit(0)
