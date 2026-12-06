import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { templates } from '@kurumi/connections/model'
import { startHost } from '@kurumi/host/testing'

let host: Awaited<ReturnType<typeof startHost>>
beforeAll(async () => {
  host = await startHost()
})
afterAll(() => host.stop())

const kurumi = async (args: string[], { stdin = '', url = host.url } = {}) => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), ...args], {
    env: { ...process.env, KURUMI_HOST_URL: url, KURUMI_HOME: host.home },
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { out, err, code }
}

test('Host の状態を Host API から読む', async () => {
  const r = await kurumi(['status'])
  expect(r.code).toBe(0)
  expect(r.out).toContain(`home\t${host.home}`)
})

test('Connection を標準入力の秘密で足し、一覧に秘密を出さず、消せる', async () => {
  expect((await kurumi(['connection', 'add', 'github'], { stdin: 'github_pat_abc\n' })).code).toBe(
    0,
  )
  const listed = await kurumi(['connection', 'list'])
  expect(listed.out).toBe('github\tgithub.com:443 api.github.com:443\n')
  expect(listed.out).not.toContain('github_pat_abc')
  expect((await kurumi(['connection', 'remove', 'github'])).code).toBe(0)
  expect((await kurumi(['connection', 'list'])).out).toBe('')
})

test('Host が断った操作は、理由を 1 行で出して 1 で終わる', async () => {
  const wrong = await kurumi(['connection', 'add', 'anthropic'], { stdin: 'github_pat_abc' })
  expect(wrong).toMatchObject({
    code: 1,
    err: 'kurumi: the secret for anthropic must start with sk-ant-oat\n',
  })
  const noModel = await kurumi(['run', 'start', 'hello'])
  expect(noModel.code).toBe(1)
  expect(noModel.err).toContain('name a connection for api.anthropic.com:443')
  const missing = await kurumi(['connection', 'remove', 'nope'])
  expect(missing).toMatchObject({ code: 1, err: 'kurumi: no connection named nope\n' })
})

test('Host のトークンが無ければ、Host を起こすよう出して 1 で終わる。--help は Host 無しでも出る', async () => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), 'status'], {
    env: { ...process.env, KURUMI_HOST_URL: host.url, KURUMI_HOME: '/nonexistent-kurumi-home' },
    stderr: 'pipe',
  })
  expect(await proc.exited).toBe(1)
  expect(await new Response(proc.stderr).text()).toContain('start the Host with bun run host')
  const help = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), '--help'], {
    env: { ...process.env, KURUMI_HOME: '/nonexistent-kurumi-home' },
    stdout: 'pipe',
  })
  expect(await help.exited).toBe(0)
  expect(await new Response(help.stdout).text()).toContain('Operate and observe the Kurumi Host')
})

test('Host に繋がらなければ、そう出して 1 で終わる', async () => {
  const r = await kurumi(['status'], { url: 'http://127.0.0.1:9' })
  expect(r.code).toBe(1)
  expect(r.err).toContain('kurumi: cannot reach the Host')
})

test('Zsh の補完を CLI の定義から作る。Template は保管が知る名前を候補に出す', async () => {
  const r = await kurumi(['--completions', 'zsh'])
  expect(r.code).toBe(0)
  expect(r.out).toStartWith('#compdef kurumi')
  for (const line of [
    "'connection:Manage Connections'",
    "'remove:Remove a Connection'",
    "'show:Show a Run with its gateway events'",
    `:Template to make the Connection from:(${Object.keys(templates).join(' ')})`,
    "'*--connection[Connection the Run may use (repeatable)]:value:'",
  ])
    expect(r.out).toContain(line)
  expect((await kurumi(['connection', 'add', 'nope'])).code).not.toBe(0)
})
