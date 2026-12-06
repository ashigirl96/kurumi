import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import type { ToolCall } from '@kurumi/host-api'
import { dockerLabel } from '@kurumi/host/run'
import { startHost } from '@kurumi/host/testing'

const token = process.env['CLAUDE_REAL_TOKEN']
const githubPat = process.env['GITHUB_REAL_PAT']
const sandboxRepo = 'ashigirl96/kurumi-sandbox'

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
    const run: { workspace: string; toolCalls: ToolCall[] } = JSON.parse(
      (await kurumi(['run', 'show', id])).out,
    )
    expect(await Bun.file(join(run.workspace, 'answer.txt')).text()).toContain('kurumi-ok')
    expect(run.toolCalls).toContainEqual(
      expect.objectContaining({
        name: 'Bash',
        input: expect.objectContaining({ command: expect.stringContaining('answer.txt') }),
        result: expect.objectContaining({ isError: false }),
      }),
    )
    expect(await leftovers(['ps', '-a'])).toBe('')
    expect(await leftovers(['network', 'ls'])).toBe('')
  },
  300_000,
)

test.skipIf(token === undefined || githubPat === undefined)(
  'Agent が案内だけを頼りに codemode exec で kurumi-sandbox の issue を読み、目印の comment を書く',
  async () => {
    // 同じ host で前の試験が足した anthropic があれば、足し直しは断られるだけでよい
    await kurumi(['connection', 'add', 'anthropic'], token)
    expect((await kurumi(['connection', 'add', 'github'], githubPat)).code).toBe(0)
    const marker = `kurumi-codemode-${crypto.randomUUID().slice(0, 8)}`
    const github = (path: string, init: RequestInit = {}) =>
      fetch(`https://api.github.com/repos/${sandboxRepo}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${githubPat}`, 'user-agent': 'kurumi-real-test' },
      })
    const issue: { number: number } = JSON.parse(
      await (
        await github('/issues', {
          method: 'POST',
          body: JSON.stringify({
            title: `codemode check ${marker}`,
            body: 'Read me, then comment.',
          }),
        })
      ).text(),
    )
    try {
      const r = await kurumi([
        'run',
        'start',
        '-c',
        'anthropic',
        '-c',
        'github',
        `Using only the Actions listed in your rules, read issue #${issue.number} of ${sandboxRepo}, then add a comment to it whose body is exactly: ${marker}. Reply with exactly: done`,
      ])
      expect(r.code).toBe(0)
      const id = (await kurumi(['run', 'list'])).out.split('\t')[0]!
      const run: {
        plugins: string[]
        events: { kind: string; host?: string }[]
        toolCalls: ToolCall[]
      } = JSON.parse((await kurumi(['run', 'show', id])).out)
      expect(run.plugins).toEqual(['github'])
      expect(run.toolCalls).toContainEqual(
        expect.objectContaining({
          name: 'Bash',
          input: expect.objectContaining({ command: expect.stringContaining('codemode exec') }),
          result: expect.objectContaining({ isError: false }),
        }),
      )
      // 出来事は HTTP の観測で、どの Action が動いたかの証明ではない。comment は GitHub で確かめる
      expect(run.events).toContainEqual(
        expect.objectContaining({ kind: 'sent', host: 'api.github.com' }),
      )
      const comments: { body: string }[] = JSON.parse(
        await (await github(`/issues/${issue.number}/comments`)).text(),
      )
      expect(comments.map((c) => c.body.trim())).toContain(marker)
    } finally {
      await github(`/issues/${issue.number}`, {
        method: 'PATCH',
        body: JSON.stringify({ state: 'closed' }),
      })
    }
  },
  300_000,
)
