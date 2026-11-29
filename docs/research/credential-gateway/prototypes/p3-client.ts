// PROTOTYPE in-container client for P3: one long passthrough tunnel + one long MITM stream, then fresh requests.
// Prints one line per event; the host runner timestamps lines on arrival so everything is on one clock.
import { connect } from 'node:net'

const token = decodeURIComponent(new URL(process.env['HTTPS_PROXY']!).password)
const connectReq = (target: string) =>
  `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${Buffer.from(`turn:${token}`).toString('base64')}\r\n\r\n`

const tunnel = new Promise<void>((resolve) => {
  const s = connect(3128, 'kcg-relay', () => s.write(connectReq('slow.kurumi.test:9000')))
  let established = false
  s.on('data', (d) => {
    const text = d.toString()
    if (!established) return void ((established = true), console.log(`tunnel-established ${text.split('\r\n')[0]}`))
    for (const l of text.trim().split('\n')) console.log(`tunnel-data ${l}`)
  })
  s.on('error', (e: NodeJS.ErrnoException) => console.log(`tunnel-error ${e.code}`))
  s.on('close', () => (console.log('tunnel-closed'), resolve()))
})

const stream = (async () => {
  try {
    const res = await fetch('https://inject.kurumi.test/stream')
    console.log(`stream-established ${res.status}`)
    const reader = res.body!.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return console.log('stream-closed done')
      for (const l of new TextDecoder().decode(value).trim().split('\n')) console.log(`stream-data ${l}`)
    }
  } catch (e) {
    console.log(`stream-closed error ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`)
  }
})()

await Promise.race([Promise.all([tunnel, stream]), Bun.sleep(30_000)])
await Bun.sleep(300)

const fresh = await new Promise<string>((resolve) => {
  const s = connect(3128, 'kcg-relay', () => s.write(connectReq('example.com:443')))
  s.once('data', (d) => (s.destroy(), resolve(d.toString().split('\r\n')[0]!)))
  s.on('error', (e: NodeJS.ErrnoException) => resolve(`error ${e.code}`))
  s.on('close', () => resolve('closed without response'))
  s.setTimeout(5000, () => (s.destroy(), resolve('timeout')))
})
console.log(`new-connect ${fresh}`)
const f = await fetch('https://inject.kurumi.test/', { signal: AbortSignal.timeout(5000) }).then((r) => `${r.status}`, (e) => `error ${e.code ?? e.message}`)
console.log(`new-fetch ${f}`)
process.exit(0)
