import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const main = join(import.meta.dir, 'main.ts')
const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

const kurumi = async (home: string, args: string[], stdin = '') => {
  const proc = Bun.spawn(['bun', main, ...args], {
    env: { ...process.env, KURUMI_HOME: home },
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

test('Connection を標準入力の秘密で足し、一覧に秘密を出さず、消せる', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-home-'))
  homes.push(home)
  expect((await kurumi(home, ['connection', 'add', 'github'], 'github_pat_abc\n')).code).toBe(0)
  const listed = await kurumi(home, ['connection', 'list'])
  expect(listed.out).toBe('github\tgithub.com:443 api.github.com:443\n')
  expect(listed.out).not.toContain('github_pat_abc')
  expect((await kurumi(home, ['connection', 'remove', 'github'])).code).toBe(0)
  expect((await kurumi(home, ['connection', 'list'])).out).toBe('')
})

test('雛形と違う種類の秘密と、無い Connection やモデルの API の無い Connection を名指す実行は、コンテナを作る前に断る', async () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-home-'))
  homes.push(home)
  const wrong = await kurumi(home, ['connection', 'add', 'anthropic'], 'github_pat_abc')
  expect(wrong.code).toBe(2)
  expect(wrong.err).toContain('must start with sk-ant-oat')
  const missing = await kurumi(home, ['run', '-c', 'anthropic', 'hello'])
  expect(missing.code).toBe(2)
  expect(missing.err).toContain('no connection named anthropic')
  expect((await kurumi(home, ['connection', 'add', 'github'], 'github_pat_abc')).code).toBe(0)
  const noModel = await kurumi(home, ['run', '-c', 'github', 'hello'])
  expect(noModel.code).toBe(2)
  expect(noModel.err).toContain('name a connection for api.anthropic.com:443')
})
