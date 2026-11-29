// PROTOTYPE fake upstreams on host loopback: the MITM host's upstream (reports whether the canary arrived,
// never echoes it) and a slow TCP streamer for the passthrough tunnel.
import { createServer } from 'node:net'

export const CANARY = 'CANARY_KCG_7d41b9e0a2c6'

export const startFakes = (log: (e: Record<string, unknown>) => void = (e) => console.log(JSON.stringify(e))) => {
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 255,
    fetch(req) {
      const path = new URL(req.url).pathname
      const arrived = req.headers.get('authorization') === `Bearer ${CANARY}`
      log({ fake: 'inject-upstream', path, canary_arrived: arrived })
      if (path === '/stream') {
        let n = 0
        return new Response(
          new ReadableStream({
            async pull(c) {
              await Bun.sleep(500)
              c.enqueue(new TextEncoder().encode(`chunk ${n++}\n`))
            },
            cancel: () => log({ fake: 'inject-upstream', event: 'stream-cancelled', afterChunks: n, at: performance.now() }),
          }),
          { headers: { 'content-type': 'text/plain' } },
        )
      }
      const html = `<!doctype html><html><head><title>inject canary_arrived=${arrived}</title></head><body><h1>canary_arrived=${arrived}</h1></body></html>`
      return new Response(html, { headers: { 'content-type': 'text/html' } })
    },
  })
  const slow = createServer((s) => {
    let n = 0
    const timer = setInterval(() => s.write(`tick ${n++}\n`), 500)
    s.on('error', () => {})
    s.on('close', () => (clearInterval(timer), log({ fake: 'slow-upstream', event: 'closed', afterTicks: n, at: performance.now() })))
  }).listen(0, '127.0.0.1')
  return {
    httpPort: http.port!,
    slowPort: () => (slow.address() as { port: number }).port,
    stop: () => (http.stop(true), slow.close()),
  }
}
