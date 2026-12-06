import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { dockerLabel } from '@kurumi/host/run'
import { startHost } from '@kurumi/host/testing'

const token = process.env['CLAUDE_REAL_TOKEN']

let host: Awaited<ReturnType<typeof startHost>>
beforeAll(async () => {
  if (token !== undefined) host = await startHost()
})
afterAll(() => host?.stop())

const kurumi = async (args: string[], stdin = '') => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), ...args], {
    env: { ...process.env, KURUMI_HOST_URL: host.url, KURUMI_HOME: host.home },
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return { out, code }
}

const leftovers = async (kind: ['ps', '-a'] | ['network', 'ls']) => {
  const proc = Bun.spawn(['docker', ...kind, '-q', '--filter', `label=${dockerLabel(host.home)}`], {
    stdout: 'pipe',
  })
  return (await new Response(proc.stdout).text()).trim()
}

test.skipIf(token === undefined)(
  'CLI から始めた Run を Host が本物の Claude Code で最後まで動かし、コンテナとネットワークを残さない',
  async () => {
    expect((await kurumi(['connection', 'add', 'anthropic'], token)).code).toBe(0)
    const r = await kurumi([
      'run',
      'start',
      '-c',
      'anthropic',
      'Write the word kurumi-ok into /work/answer.txt with the Bash tool, then reply with exactly: kurumi-ok',
    ])
    expect(r.code).toBe(0)
    expect(r.out).toContain('kurumi-ok')
    const id = (await kurumi(['run', 'list'])).out.split('\t')[0]!
    const run: { workspace: string } = JSON.parse((await kurumi(['run', 'show', id])).out)
    expect(await Bun.file(join(run.workspace, 'answer.txt')).text()).toContain('kurumi-ok')
    expect(await leftovers(['ps', '-a'])).toBe('')
    expect(await leftovers(['network', 'ls'])).toBe('')
  },
  300_000,
)
