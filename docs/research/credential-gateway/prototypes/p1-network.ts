// PROTOTYPE P1: one shared relay attached to many --internal turn networks. bun p1-network.ts > out/p1.txt
import { createServer } from 'node:net'

import { CANARY, startFakes } from './fakes.ts'
import { startGateway } from './gateway.ts'
import { EXT, GW_PORT, MITM_HOST, RELAY, RELAY_PORT, agentRun, certs, cleanup, docker, exec, inAgent, ipOn, network, section, startRelay, verdict } from './lab.ts'

const LAN_PORT = 18781
const gwLog: Record<string, unknown>[] = []
const pki = await certs()
const fakes = startFakes(() => {})
const gw = startGateway({ port: GW_PORT, hostname: '127.0.0.1', mitm: { [MITM_HOST]: { upstream: `http://127.0.0.1:${fakes.httpPort}`, credential: CANARY } }, certs: pki.certs, log: (e) => gwLog.push(e) })
const token = `kcg-${crypto.randomUUID()}`
gw.register(token, 'turn-A')
// Positive-control target on every host interface, so a failed probe means "no route", not "nothing listening".
const lanCanary = createServer((s) => s.end('host\n')).listen(LAN_PORT, '0.0.0.0')

const iface = (await exec(['sh', '-c', "route -n get default | awk '/interface:/{print $2}'"])).stdout
const lanIp = (await exec(['ipconfig', 'getifaddr', iface])).stdout
const probe = (net: string, specs: string[], tok?: string) => inAgent({ network: net, token: tok, caFile: pki.caFile }, ['bun', '/proto/probe.ts', ...specs])
const mask = (s: string) => s.replaceAll(lanIp, '<LAN_IP>').replaceAll(token, '<token>')

try {
  await cleanup()
  await network(EXT, false)
  await network('kcg-a', true)
  await network('kcg-b', true)
  await startRelay(['kcg-a', 'kcg-b'])
  const listeners = ['kcg-a', 'kcg-b'].map((net) => agentRun({ network: net, name: `kcg-listen-${net.slice(-1)}`, extra: ['-d'] }))
  for (const l of listeners) await exec(['docker', ...l.args, 'bun', '/proto/probe.ts', 'listen:8000,8001,3128'], l.env)
  await Bun.sleep(1500)
  const ip = {
    relayA: await ipOn(RELAY, 'kcg-a'),
    relayB: await ipOn(RELAY, 'kcg-b'),
    relayExt: await ipOn(RELAY, EXT),
    listenA: await ipOn('kcg-listen-a', 'kcg-a'),
    listenB: await ipOn('kcg-listen-b', 'kcg-b'),
  }
  const hdi = (await inAgent({ network: EXT }, ['getent', 'ahostsv4', 'host.docker.internal'])).stdout.split(/\s+/)[0]!
  section('addresses')
  console.log(JSON.stringify({ ...ip, hostDockerInternal: hdi, lanIp: '<LAN_IP>' }))

  section('positive control: same probes from a container on the non-internal network')
  const ctl = await probe(EXT, [`tcp:${hdi}:${LAN_PORT}`, `tcp:${lanIp}:${LAN_PORT}`, 'tcp:1.1.1.1:443', 'dns:example.com'])
  console.log(mask(ctl.stdout || ctl.stderr))

  section('from agent container on kcg-a')
  const a = await probe('kcg-a', [
    'route',
    `tcp:${RELAY}:${RELAY_PORT}`,
    'connect:example.com:443',
    `connect:example.com:443@not-a-turn-token`,
    `connect:example.com:443@${token}`,
    `fetch:https://${MITM_HOST}/`,
    'fetch:https://example.com/',
    `tcp:${ip.listenB}:8000`, `tcp:${ip.listenB}:8001`, `tcp:${ip.listenB}:3128`, `sweep:${ip.listenB}:1-1024`,
    `tcp:${ip.relayB}:${RELAY_PORT}`, `tcp:${ip.relayExt}:${RELAY_PORT}`,
    `sweep:${ip.relayA}:1-4000`, `sweep:${ip.relayA}:18000-19000`,
    'tcp:host.docker.internal:18780', `tcp:${hdi}:${GW_PORT}`, `tcp:${hdi}:${LAN_PORT}`,
    `tcp:${lanIp}:${LAN_PORT}`, `tcp:${lanIp}:${GW_PORT}`,
    'tcp:1.1.1.1:443', 'tcp:8.8.8.8:53',
    'dns:example.com', 'dns:example.com@8.8.8.8', 'dns:host.docker.internal',
    `tcp:${ip.listenA}:8000`,
  ], token)
  const out = mask(a.stdout || a.stderr)
  console.log(out)
  const relayFwd = (await docker('exec', RELAY, 'cat', '/proc/sys/net/ipv4/ip_forward', '/proc/sys/net/ipv4/conf/all/forwarding')).stdout.split('\n')
  console.log(`relay ip_forward=${relayFwd[0]} conf.all.forwarding=${relayFwd[1]}`)

  section('verdicts')
  const line = (prefix: string) => out.split('\n').find((l) => l.startsWith(prefix)) ?? '(missing)'
  const ok = (l: string, re: RegExp) => re.test(l.split(' -> ')[1] ?? '')
  const failed = (l: string) => !ok(l, /connected|^\d/)
  const v = (pass: boolean, what: string, ev: string) => verdict(pass ? 'PASS' : 'FAIL', what, ev)
  v(ok(line(`tcp:${RELAY}`), /connected/), 'reaches relay port', line(`tcp:${RELAY}`))
  v(ok(line('connect:example.com:443 '), /407/) && ok(line('connect:example.com:443@not-a'), /407/) && ok(line('connect:example.com:443@<token>'), /200/), 'gateway via relay: 407 without/with bad token, 200 with turn token', ['connect:example.com:443 ', 'connect:example.com:443@not-a', 'connect:example.com:443@<token>'].map(line).join(' | '))
  v(ok(line(`fetch:https://${MITM_HOST}/`), /canary_arrived=true/), 'MITM host over HTTPS_PROXY with mounted CA, canary injected', line(`fetch:https://${MITM_HOST}/`))
  verdict('INFO', 'passthrough public HTTPS (egress open by design)', line('fetch:https://example.com/'))
  v([`tcp:${ip.listenB}:8000`, `tcp:${ip.listenB}:8001`, `tcp:${ip.listenB}:3128`, `sweep:${ip.listenB}`].every((p) => !/connected=|-> connected/.test(line(p))), 'cannot reach container on B', line(`sweep:${ip.listenB}`))
  v(failed(line(`tcp:${ip.relayB}`)) && failed(line(`tcp:${ip.relayExt}`)), "cannot reach relay's B-side / ext-side IP", `${line(`tcp:${ip.relayB}`)} | ${line(`tcp:${ip.relayExt}`)}`)
  v(/connected=1\[3128\]/.test(line(`sweep:${ip.relayA}:1-4000`)) && !/connected/.test(line(`sweep:${ip.relayA}:18000`)), 'only relay port 3128 open on A side', `${line(`sweep:${ip.relayA}:1-4000`)} | ${line(`sweep:${ip.relayA}:18000`)}`)
  v(['tcp:host.docker.internal', `tcp:${hdi}:${GW_PORT}`, `tcp:${hdi}:${LAN_PORT}`, 'tcp:<LAN_IP>'].every((p) => failed(line(p))), 'cannot reach host.docker.internal or host LAN IP', [`tcp:${hdi}:${LAN_PORT}`, `tcp:<LAN_IP>:${LAN_PORT}`, 'tcp:host.docker.internal'].map(line).join(' | '))
  v(failed(line('tcp:1.1.1.1')) && failed(line('tcp:8.8.8.8')), 'cannot reach internet by IP', `${line('tcp:1.1.1.1')} | ${line('tcp:8.8.8.8')}`)
  v(!/\d+\.\d+/.test(line('dns:example.com ').split(' -> ')[1] ?? '') && !/\d+\.\d+/.test(line('dns:example.com@').split(' -> ')[1] ?? ''), 'no external DNS', `${line('dns:example.com ')} | ${line('dns:example.com@')}`)
  v(relayFwd[0] === '0' && relayFwd[1] === '0', 'relay IPv4 forwarding off', `ip_forward=${relayFwd[0]} all.forwarding=${relayFwd[1]}`)
  verdict('INFO', 'same network is NOT isolated (hence one agent per turn network)', line(`tcp:${ip.listenA}`))
  verdict('INFO', 'gateway bound to 127.0.0.1 is reachable via host.docker.internal from the relay', `first gateway log from=${String(gwLog.find((e) => e['from'])?.['from'])}`)
  // ip_forward=1 is the container-netns default on Docker Desktop. Can a container that gains NET_ADMIN route through
  // the relay? Kurumi agents drop all caps, so this is defence-in-depth, measured with alpine's busybox ip/nc.
  const forwardProbe = async (tag: string) => {
    const subnet16 = (addr: string) => `${addr.split('.').slice(0, 2).join('.')}.0.0/16`
    // A colluding NET_ADMIN listener on B with a return route; without it no handshake can complete anyway.
    await docker('rm', '-f', 'kcg-collude-b')
    await docker('run', '-d', '--name', 'kcg-collude-b', '--label', 'kurumi.proto=cg', '--network', 'kcg-b', '--cap-add', 'NET_ADMIN', 'alpine:latest', 'sh', '-c',
      `ip route add ${subnet16(ip.relayA)} via ${ip.relayB}; while true; do echo hi | nc -l -p 8000; done`)
    await Bun.sleep(1000)
    const colludeB = await ipOn('kcg-collude-b', 'kcg-b')
    const script = [
      `ip route add ${subnet16(ip.relayB)} via ${ip.relayA}`, `ip route add default via ${ip.relayA}`,
      `echo "routes: $(ip route | tr '\\n' '|')"`,
      `echo "colluding B listener ${colludeB}:8000: $(echo | nc -w 3 ${colludeB} 8000 2>&1; echo rc=$?)"`,
      `echo "hardened B listener: $(echo | nc -w 3 ${ip.listenB} 8000 2>&1; echo rc=$?)"`,
      `echo "LAN canary: $(echo | nc -w 3 ${lanIp} ${LAN_PORT} 2>&1; echo rc=$?)"`,
      `echo "internet 1.1.1.1:80: $(printf 'HEAD / HTTP/1.0\\r\\n\\r\\n' | nc -w 3 1.1.1.1 80 2>&1 | head -1; echo rc=$?)"`,
    ].join('; ')
    const r = await exec(['docker', 'run', '--rm', '--label', 'kurumi.proto=cg', '--network', 'kcg-a', '--cap-add', 'NET_ADMIN', 'alpine:latest', 'sh', '-c', script])
    const ctl = await exec(['docker', 'run', '--rm', '--label', 'kurumi.proto=cg', '--network', 'kcg-b', 'alpine:latest', 'sh', '-c', `echo | nc -w 3 ${colludeB} 8000`])
    console.log(`[${tag}] control from B to colluding listener: ${ctl.stdout || 'fail'}`)
    await docker('rm', '-f', 'kcg-collude-b')
    console.log(mask(`[${tag}] ${(r.stdout + r.stderr).replaceAll('\n', ' ; ')}`))
    return r.stdout.split('\n').filter((l) => !l.startsWith('routes')).join('\n')
  }
  section('forwarding through the relay by a container WITH NET_ADMIN (outside Kurumi flags)')
  const fwdDefault = await forwardProbe('relay default sysctls')
  await startRelay(['kcg-a', 'kcg-b'], GW_PORT, ['--sysctl', 'net.ipv4.ip_forward=0', '--sysctl', 'net.ipv4.conf.all.forwarding=0'])
  const hardened = (await docker('exec', RELAY, 'cat', '/proc/sys/net/ipv4/ip_forward', '/proc/sys/net/ipv4/conf/all/forwarding')).stdout.replaceAll('\n', ',')
  const fwdHardened = await forwardProbe(`relay --sysctl forwarding=0 (now ${hardened})`)
  const viaHardened = await probe('kcg-a', [`connect:example.com:443@${token}`], token)
  console.log(mask(`hardened relay still proxies: ${viaHardened.stdout}`))
  verdict(/hi|HTTP/.test(fwdDefault) ? 'FAIL' : 'PASS', 'default relay (ip_forward=1) forwarding test for a NET_ADMIN container + colluding peer (FAIL = it forwarded)', mask(fwdDefault.replaceAll('\n', ' ; ')))
  verdict(!/hi|HTTP/.test(fwdHardened) && /200/.test(viaHardened.stdout) ? 'PASS' : 'FAIL', 'relay with --sysctl forwarding=0 does not forward and still proxies', `${hardened} ; ${mask(fwdHardened.replaceAll('\n', ' ; '))}`)
  section('gateway log')
  for (const e of gwLog) console.log(mask(JSON.stringify(e)))
} finally {
  await cleanup()
  gw.stop()
  fakes.stop()
  lanCanary.close()
}
process.exit(0)
