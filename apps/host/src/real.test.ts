import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { dockerLabel } from './run.ts'

// 本物の Docker Desktop for Mac と Claude Code の OAuth トークン（sk-ant-oat…）が要る
const token = process.env['CLAUDE_REAL_TOKEN']
const home = mkdtempSync(join(tmpdir(), 'kurumi-real-'))
afterAll(() => rmSync(home, { recursive: true, force: true }))

const kurumi = async (args: string[], stdin = '') => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), ...args], {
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

const leftovers = async (kind: 'ps -a' | 'network ls') => {
  const proc = Bun.spawn(['sh', '-c', `docker ${kind} -q --filter label=${dockerLabel}`], {
    stdout: 'pipe',
  })
  return (await new Response(proc.stdout).text()).trim()
}

test.skipIf(token === undefined)(
  '会話の仕組みを持たずに、1 つのプロンプトを本物の Claude Code で最後まで動かし、コンテナとネットワークを残さない',
  async () => {
    expect((await kurumi(['connection', 'add', 'anthropic'], token)).code).toBe(0)
    const r = await kurumi([
      'run',
      '-c',
      'anthropic',
      'Write the word kurumi-ok into /work/answer.txt with the Bash tool, then reply with exactly: kurumi-ok',
    ])
    expect(r.code).toBe(0)
    expect(r.out).toContain('kurumi-ok')
    const [run] = readdirSync(join(home, 'runs'))
    expect(await Bun.file(join(home, 'runs', run!, 'work', 'answer.txt')).text()).toContain(
      'kurumi-ok',
    )
    expect(await leftovers('ps -a')).toBe('')
    expect(await leftovers('network ls')).toBe('')
  },
  300_000,
)
