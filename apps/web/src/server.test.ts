import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { freePort, startHost } from '@kurumi/host/testing'

let host: Awaited<ReturnType<typeof startHost>>
let web: Awaited<ReturnType<typeof startWeb>>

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
  const signIn = await fetch(
    `${url}/sign-in?token=${readFileSync(join(home, 'web-token'), 'utf8')}`,
    { redirect: 'manual' },
  )
  const cookie = signIn.headers.get('set-cookie')!.split(';')[0]!
  return { proc, url, cookie }
}

beforeAll(async () => {
  host = await startHost()
  web = await startWeb(host.home)
})
afterAll(async () => {
  web.proc.kill()
  await host.stop()
})

test('端末の URL で入ったブラウザの /api だけを、トークンを付けて Host へ中継する', async () => {
  expect(await (await fetch(web.url)).text()).toContain('<div id="root">')
  const status = await fetch(`${web.url}/api/status`, { headers: { cookie: web.cookie } })
  expect(status.status).toBe(200)
  expect((await status.json()).home).toBe(host.home)
})

test('入場のクッキーが無い要求は、Host ヘッダーを偽っても中継しない', async () => {
  expect((await fetch(`${web.url}/api/status`)).status).toBe(401)
  const forged = await fetch(`${web.url}/api/connections`, {
    method: 'POST',
    headers: { host: `127.0.0.1:${new URL(web.url).port}`, 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'github', secret: 'github_pat_from_container' }),
  })
  expect(forged.status).toBe(401)
  expect((await fetch(`${web.url}/sign-in?token=wrong`, { redirect: 'manual' })).status).toBe(403)
})

test('自分の番地でない Host ヘッダーの要求は、クッキーがあっても中継しない', async () => {
  const r = await fetch(`${web.url}/api/status`, {
    headers: { host: 'evil.example', cookie: web.cookie },
  })
  expect(r.status).toBe(403)
})

test('ほかのサイトのページからの書き込みは、中継しても Host が断る', async () => {
  const r = await fetch(`${web.url}/api/connections`, {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      cookie: web.cookie,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ template: 'github', secret: 'github_pat_csrf' }),
  })
  expect(r.status).toBe(403)
})

test('Host のトークンが無ければ 503 を返す', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-web-'))
  const other = await startWeb(home)
  try {
    expect(
      (await fetch(`${other.url}/api/status`, { headers: { cookie: other.cookie } })).status,
    ).toBe(503)
  } finally {
    other.proc.kill()
    rmSync(home, { recursive: true, force: true })
  }
})
