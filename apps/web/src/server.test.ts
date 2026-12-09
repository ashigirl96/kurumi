import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { webTokenHeader } from '@kurumi/host-api'
import { fakeDocker, freePort, startHost } from '@kurumi/host/testing'

const docker = fakeDocker()
let host: Awaited<ReturnType<typeof startHost>>
let web: Awaited<ReturnType<typeof startWeb>>

const startWeb = async (home: string, hostUrl = host.url) => {
  const port = await freePort()
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'server.ts')], {
    env: {
      ...process.env,
      KURUMI_HOME: home,
      KURUMI_HOST_URL: hostUrl,
      KURUMI_WEB_PORT: String(port),
    },
    stdout: 'pipe',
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
  const token = readFileSync(join(home, 'web-token'), 'utf8')
  return { proc, url, token }
}

beforeAll(async () => {
  host = await docker.start()
  web = await startWeb(host.home)
})
afterAll(async () => {
  web.proc.kill()
  await host.stop()
  docker.remove()
})

test('入場のトークンを付けた /api だけを、Host のトークンに付け替えて中継する', async () => {
  expect(await (await fetch(web.url)).text()).toContain('<div id="root">')
  const status = await fetch(`${web.url}/api/status`, { headers: { [webTokenHeader]: web.token } })
  expect(status.status).toBe(200)
  expect((await status.json()).home).toBe(host.home)
})

test('入場のトークンが無い・違う要求は、Host ヘッダーを偽っても中継しない', async () => {
  expect((await fetch(`${web.url}/api/status`)).status).toBe(401)
  const forged = await fetch(`${web.url}/api/connections`, {
    method: 'POST',
    headers: { host: `127.0.0.1:${new URL(web.url).port}`, 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'github', secret: 'github_pat_from_container' }),
  })
  expect(forged.status).toBe(401)
  expect(
    (await fetch(`${web.url}/api/status`, { headers: { [webTokenHeader]: 'wrong' } })).status,
  ).toBe(401)
})

test('自分の番地でない Host ヘッダーの要求は、入場のトークンがあっても中継しない', async () => {
  const r = await fetch(`${web.url}/api/status`, {
    headers: { host: 'evil.example', [webTokenHeader]: web.token },
  })
  expect(r.status).toBe(403)
})

test('ほかのサイトのページからの書き込みは、中継しても Host が断る', async () => {
  const r = await fetch(`${web.url}/api/connections`, {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      [webTokenHeader]: web.token,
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
      (await fetch(`${other.url}/api/status`, { headers: { [webTokenHeader]: other.token } }))
        .status,
    ).toBe(503)
  } finally {
    other.proc.kill()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Host に届かなければ 503 を返す', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-web-'))
  writeFileSync(join(home, 'host-token'), 'stale')
  const other = await startWeb(home, `http://127.0.0.1:${await freePort()}`)
  try {
    expect(
      (await fetch(`${other.url}/api/status`, { headers: { [webTokenHeader]: other.token } }))
        .status,
    ).toBe(503)
  } finally {
    other.proc.kill()
    rmSync(home, { recursive: true, force: true })
  }
})

test('端末でない標準出力（launchd のログ）に入場のトークンを出さず、web.webloc に入場の URL を置く', async () => {
  const webloc = readFileSync(join(host.home, 'web.webloc'), 'utf8')
  expect(webloc).toContain(
    `<string>http://localhost:${new URL(web.url).port}/#token=${web.token}</string>`,
  )
  expect(statSync(join(host.home, 'web.webloc')).mode & 0o777).toBe(0o600)
  web.proc.kill()
  const log = await new Response(web.proc.stdout).text()
  expect(log).toContain('web.webloc')
  expect(log).not.toContain(web.token)
})
