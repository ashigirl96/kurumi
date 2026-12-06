import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { freePort, startHost } from '@kurumi/host/testing'

let host: Awaited<ReturnType<typeof startHost>>
let web: ReturnType<typeof Bun.spawn>
let webUrl: string

const startWeb = async (home: string) => {
  const port = await freePort()
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'server.ts')], {
    env: {
      ...process.env,
      KURUMI_HOME: home,
      KURUMI_HOST_URL: host.url,
      KURUMI_WEB_PORT: String(port),
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const url = `http://127.0.0.1:${port}`
  for (
    let i = 0;
    !(await fetch(url).then(
      (r) => r.ok,
      () => false,
    ));
    i++
  ) {
    if (i > 100) throw new Error('the Web did not start')
    await Bun.sleep(100)
  }
  return { proc, url }
}

beforeAll(async () => {
  host = await startHost()
  ;({ proc: web, url: webUrl } = await startWeb(host.home))
})
afterAll(async () => {
  web.kill()
  await host.stop()
})

test('画面を配り、/api はトークンを付けて Host へ中継する', async () => {
  expect(await (await fetch(webUrl)).text()).toContain('<div id="root">')
  const status = await fetch(`${webUrl}/api/status`)
  expect(status.status).toBe(200)
  expect((await status.json()).home).toBe(host.home)
})

test('自分の番地でない Host ヘッダーの要求は中継しない', async () => {
  const r = await fetch(`${webUrl}/api/status`, { headers: { host: 'evil.example' } })
  expect(r.status).toBe(403)
})

test('ほかのサイトのページからの書き込みは、中継しても Host が断る', async () => {
  const r = await fetch(`${webUrl}/api/connections`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'github', secret: 'github_pat_csrf' }),
  })
  expect(r.status).toBe(403)
})

test('Host のトークンが無ければ 503 を返す', async () => {
  const other = await startWeb('/nonexistent-kurumi-home')
  try {
    expect((await fetch(`${other.url}/api/status`)).status).toBe(503)
  } finally {
    other.proc.kill()
  }
})
