// PROTOTYPE in-container probe. bun /proto/probe.ts <spec>...
//   tcp:<host>:<port>  sweep:<host>:<from>-<to>  dns:<name>[@server]  fetch:<url>  connect:<target>[@token]  route  listen:<p>,<p>
import { Resolver } from 'node:dns/promises'
import { connect, createServer } from 'node:net'

const tcp = (host: string, port: number, ms = 1500) =>
  new Promise<string>((resolve) => {
    const s = connect(port, host)
    const done = (v: string) => (s.destroy(), resolve(v))
    s.setTimeout(ms, () => done('timeout'))
    s.on('connect', () => done('connected'))
    s.on('error', (e: NodeJS.ErrnoException) => done(e.code ?? e.message))
  })

const rawConnect = (target: string, token?: string) =>
  new Promise<string>((resolve) => {
    const s = connect(3128, 'kcg-relay')
    const auth = token === undefined ? '' : `Proxy-Authorization: Basic ${Buffer.from(`turn:${token}`).toString('base64')}\r\n`
    s.on('connect', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`))
    s.once('data', (d) => (s.destroy(), resolve(d.toString().split('\r\n')[0]!)))
    s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message))
    s.on('close', () => resolve('closed without response'))
    s.setTimeout(5000, () => (s.destroy(), resolve('timeout')))
  })

for (const spec of process.argv.slice(2)) {
  const [kind, ...restParts] = spec.split(':')
  const rest = restParts.join(':')
  if (kind === 'tcp') {
    const [host, port] = rest.split(/:(?=\d+$)/)
    console.log(`${spec} -> ${await tcp(host!, Number(port))}`)
  } else if (kind === 'sweep') {
    const [host, range] = rest.split(/:(?=\d+-\d+$)/)
    const [from, to] = range!.split('-').map(Number)
    const tally: Record<string, number[]> = {}
    const ports = Array.from({ length: to! - from! + 1 }, (_, i) => from! + i)
    for (let i = 0; i < ports.length; i += 256) {
      const batch = ports.slice(i, i + 256)
      const res = await Promise.all(batch.map((p) => tcp(host!, p, 1000)))
      res.forEach((r, j) => (tally[r] ??= []).push(batch[j]!))
    }
    const summary = Object.entries(tally).map(([r, ps]) => `${r}=${ps.length}${r === 'connected' ? `[${ps.join(',')}]` : ''}`)
    console.log(`${spec} -> ${summary.join(' ')}`)
  } else if (kind === 'dns') {
    const [name, server] = rest.split('@')
    const r = new Resolver({ timeout: 2000, tries: 1 })
    if (server) r.setServers([server])
    console.log(`${spec} -> ${await r.resolve4(name!).then((a) => a.join(','), (e) => e.code ?? String(e))}`)
  } else if (kind === 'fetch') {
    const r = await fetch(rest, { signal: AbortSignal.timeout(15000) }).then(
      async (res) => `${res.status} ${(await res.text()).match(/<title>(.*?)<\/title>/)?.[1] ?? ''}`,
      (e) => `error ${e.code ?? e.message}`,
    )
    console.log(`${spec} -> ${r}`)
  } else if (kind === 'connect') {
    const [target, token] = rest.split('@')
    console.log(`${spec} -> ${await rawConnect(target!, token)}`)
  } else if (kind === 'route') {
    const lines = (await Bun.file('/proc/net/route').text()).trim().split('\n').slice(1)
    const hasDefault = lines.some((l) => l.split('\t')[1] === '00000000')
    console.log(`route -> entries=${lines.length} default_route=${hasDefault}`)
  } else if (kind === 'listen') {
    for (const p of rest.split(',')) createServer((s) => s.end('hi\n')).listen(Number(p))
    console.log(`listening ${rest}`)
    await new Promise(() => {})
  }
}
