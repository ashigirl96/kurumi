import { expect, test } from 'bun:test'

import { fakeSlack } from './testing.ts'

test('fakeSlack は、別のサーバーが 127.0.0.1 で待つポートを OS から渡されても、apiBase で自分が答える', async () => {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
  const next = probe.port! + 1
  void probe.stop(true)
  // Claude Code のように 127.0.0.1 で待ち、知らない道に 404 を返すサーバーで、OS が次に配るポートを埋める。
  const others = Array.from({ length: 20 }, (_, i) => {
    try {
      return Bun.serve({
        port: next + i,
        hostname: '127.0.0.1',
        fetch: () => new Response('not found', { status: 404 }),
      })
    } catch {
      return undefined
    }
  })
  const slack = fakeSlack()
  try {
    const response = await fetch(`${slack.apiBase}/auth.test`, { method: 'POST' })
    expect(await response.json()).toMatchObject({ ok: true })
  } finally {
    slack.stop()
    for (const other of others) void other?.stop(true)
  }
})

test('fakeSlack は、閉じた Socket Mode の接続でなく、開いている最後の接続へ送る', async () => {
  const slack = fakeSlack()
  const connect = (app: string) =>
    new Promise<{ ws: WebSocket; next: () => Promise<unknown> }>((resolve) => {
      const ws = new WebSocket(`${slack.origin.replace('http', 'ws')}/ws?app=${app}`)
      const waiting: ((frame: unknown) => void)[] = []
      ws.addEventListener('message', (event) => {
        const frame: unknown = JSON.parse(String(event.data))
        const hello =
          typeof frame === 'object' && frame !== null && 'type' in frame && frame.type === 'hello'
        if (hello) resolve({ ws, next })
        else waiting.shift()?.(frame)
      })
      const next = () => new Promise<unknown>((r) => waiting.push(r))
    })
  try {
    const first = await connect('xapp-a')
    const second = await connect('xapp-b')
    await new Promise((closed) => {
      second.ws.addEventListener('close', closed)
      second.ws.close()
    })
    expect(slack.send({ type: 'lost' }, 'xapp-b')).toBe(false)
    const received = first.next()
    expect(slack.send({ type: 'ping' })).toBe(true)
    expect(await received).toEqual({ type: 'ping' })
    first.ws.close()
  } finally {
    slack.stop()
  }
}, 2000)
