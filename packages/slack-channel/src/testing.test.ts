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
