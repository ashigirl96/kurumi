import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Run, ToolCall } from '@kurumi/host-api'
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
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { out, err, code }
}

/** `kurumi run start` を流し、標準エラーに出た Workspace と Session の ID を添えて返す */
const start = async (prompt: string, ...args: string[]) => {
  const r = await kurumi(['run', 'start', '-c', 'anthropic', ...args, prompt])
  const [, run = '', workspace = '', session = ''] =
    /run (\w+), workspace (\w+), session ([\w-]+)/.exec(r.err) ?? []
  return { ...r, run, workspace, session }
}

const transcriptOf = (workspace: string, session: string) =>
  join(
    host.home,
    'workspaces',
    workspace,
    'sessions',
    session,
    'projects',
    '-work',
    `${session}.jsonl`,
  )

/** CLI の起動を待たずに Host API を呼ぶ */
const api = async (
  path: string,
  method = 'GET',
): Promise<Pick<Run, 'toolCalls' | 'status' | 'userInstructions'>> =>
  JSON.parse(
    await (
      await fetch(`${host.url}/api${path}`, {
        method,
        headers: { authorization: `Bearer ${host.token}` },
      })
    ).text(),
  )

const word = () => `kurumi-${crypto.randomUUID().slice(0, 8)}`
const remember = (w: string) => `Remember this code word: ${w}. Reply with exactly: ok`
const recall = 'What code word did I ask you to remember? Reply with just the code word.'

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
    const run: { workspaceId: string; toolCalls: ToolCall[] } = JSON.parse(
      (await kurumi(['run', 'show', id])).out,
    )
    const files = /^files\t(.+)$/m.exec((await kurumi(['workspace', 'show', run.workspaceId])).out)
    expect(await Bun.file(join(files![1]!, 'answer.txt')).text()).toContain('kurumi-ok')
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

test.skipIf(token === undefined)(
  'anthropic の Connection だけの Run で、Agent が WebFetch で公開のページの題名を読む',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const r = await start(
      'Use the WebFetch tool to fetch https://example.com and reply with exactly the title of the page.',
    )
    expect(r.code).toBe(0)
    expect(r.out).toContain('Example Domain')
    const run = await api(`/runs/${r.run}`)
    expect(run.toolCalls).toContainEqual(
      expect.objectContaining({
        name: 'WebFetch',
        result: expect.objectContaining({ isError: false }),
      }),
    )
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

test.skipIf(token === undefined)(
  '同じ Workspace の 2 つ目の Run の Agent が、1 つ目の Run で伝えた言葉を答え、1 つ目の Run のファイルを /work で読める',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const code = word()
    const content = word()
    const first = await start(
      `Remember this code word: ${code}. Also write the text ${content} into /work/note.txt with the Bash tool. Reply with exactly: ok`,
    )
    expect(first.code).toBe(0)
    const second = await start(
      'What code word did I ask you to remember? Also read /work/note.txt with the Bash tool. Reply with the code word, a space, and the content of the file.',
      '--workspace',
      first.workspace,
    )
    expect(second.code).toBe(0)
    expect(second.session).toBe(first.session)
    expect(second.out).toContain(code)
    expect(second.out).toContain(content)
  },
  600_000,
)

test.skipIf(token === undefined)(
  '会話記録を消した後と、発言の行を抜いた後の Run は、会話記録の消失という理由で失敗する',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const removed = await start(remember(word()))
    expect(removed.code).toBe(0)
    rmSync(transcriptOf(removed.workspace, removed.session))
    const afterRemoval = await start(recall, '--workspace', removed.workspace)
    expect(afterRemoval.code).toBe(1)
    expect(afterRemoval.err).toContain('transcript is lost')

    const stripped = await start(remember(word()))
    expect(stripped.code).toBe(0)
    const path = transcriptOf(stripped.workspace, stripped.session)
    const lines = readFileSync(path, 'utf8').split('\n')
    const kept = lines.filter((l) => !/"type":"(user|assistant)"/.test(l))
    expect(kept.length).toBeLessThan(lines.length)
    writeFileSync(path, kept.join('\n'))
    const afterStrip = await start(recall, '--workspace', stripped.workspace)
    expect(afterStrip.code).toBe(1)
    expect(afterStrip.err).toContain('transcript is lost')
  },
  600_000,
)

test.skipIf(token === undefined)(
  'コンパクションの後も、前の Run の uuid が会話記録に残り、同じ Session の Run が続く',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const code = word()
    const first = await start(remember(code))
    expect(first.code).toBe(0)
    const compacted = await start('/compact', '--workspace', first.workspace)
    expect(compacted.code).toBe(0)
    expect(readFileSync(transcriptOf(first.workspace, first.session), 'utf8')).toContain(
      'compact_boundary',
    )
    const after = await start(recall, '--workspace', first.workspace)
    expect(after.code).toBe(0)
    expect(after.out).toContain(code)
    const again = await start('Reply with exactly: still-ok', '--workspace', first.workspace)
    expect(again.code).toBe(0)
    expect(again.out).toContain('still-ok')
  },
  600_000,
)

test.skipIf(token === undefined)(
  'リセットの後の Run の Agent は、リセットの前の Run で伝えた言葉を答えられない',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const code = word()
    const first = await start(remember(code))
    expect(first.code).toBe(0)
    const reset = await kurumi(['workspace', 'reset', first.workspace])
    expect(reset.code).toBe(0)
    const after = await start(recall, '--workspace', first.workspace)
    expect(after.code).toBe(0)
    expect(after.session).not.toBe(first.session)
    expect(after.out).not.toContain(code)
  },
  600_000,
)

test.skipIf(token === undefined)(
  'ツールの呼び出しの途中で止めた Run の後の Run が、同じ Session の会話を続け、呼び出しが途中で終わったことを答える',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const code = word()
    const first = await start(remember(code))
    expect(first.code).toBe(0)
    const long = await start(
      'Run `sleep 120 && echo slept` with the Bash tool, then reply with exactly: done',
      '--workspace',
      first.workspace,
      '--detach',
    )
    expect(long.code).toBe(0)
    for (let i = 0; ; i++) {
      const run: { toolCalls: ToolCall[] } = JSON.parse(
        (await kurumi(['run', 'show', long.run])).out,
      )
      if (run.toolCalls.length > 0) break
      if (i > 120) throw new Error('the agent did not call a tool')
      await Bun.sleep(1000)
    }
    const cancelled = await kurumi(['run', 'cancel', long.run])
    expect(cancelled.code).toBe(0)
    expect(cancelled.out).toStartWith(`${long.run}\tinterrupted\t`)
    expect(await leftovers(['ps', '-a'])).toBe('')
    expect(await leftovers(['network', 'ls'])).toBe('')
    const shown: { status: unknown } = JSON.parse((await kurumi(['run', 'show', long.run])).out)
    expect(shown.status).toEqual({ _tag: 'interrupted', by: 'user' })

    const after = await start(
      'What code word did I ask you to remember? Did the sleep command in the previous turn print "slept"? Reply with the code word, a space, and then yes if it printed "slept", or no if it was cut off or you do not know.',
      '--workspace',
      first.workspace,
    )
    expect(after.code).toBe(0)
    expect(after.session).toBe(first.session)
    expect(after.out).toContain(code)
    expect(after.out.toLowerCase()).toMatch(/\bno\b/)
  },
  600_000,
)

test.skipIf(token === undefined)(
  '発言が流れた直後に止めた Run の後も、同じ Session の Run は会話記録の消失で失敗しない',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const run = await start(
      'Run `echo 1` with the Bash tool, then reply with exactly: done',
      '--detach',
    )
    expect(run.code).toBe(0)
    // CLI の起動を待たずに止め、Claude Code が会話記録に書く前の発言を狙う
    for (let i = 0; (await api(`/runs/${run.run}`)).toolCalls.length === 0; i++) {
      if (i > 12_000) throw new Error('the agent did not call a tool')
      await Bun.sleep(10)
    }
    expect((await api(`/runs/${run.run}/cancel`, 'POST')).status._tag).toBe('interrupted')
    const after = await start('Reply with exactly: still-ok', '--workspace', run.workspace)
    expect(after.err).not.toContain('transcript is lost')
    expect(after.code).toBe(0)
  },
  600_000,
)

// Host を起こし直すので、最後に置く
test.skipIf(token === undefined)(
  'Host を Run の途中で kill -9 で止めて起こし直すと、残ったコンテナが消えた後、同じ Workspace の次の Run が前の会話を覚えている',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const code = word()
    const first = await start(remember(code))
    expect(first.code).toBe(0)
    const long = await start(
      'Run `sleep 120` with the Bash tool, then reply with exactly: done',
      '--workspace',
      first.workspace,
      '--detach',
    )
    expect(long.code).toBe(0)
    for (let i = 0; ; i++) {
      const run: { toolCalls: ToolCall[] } = JSON.parse(
        (await kurumi(['run', 'show', long.run])).out,
      )
      if (run.toolCalls.length > 0) break
      if (i > 120) throw new Error('the agent did not call a tool')
      await Bun.sleep(1000)
    }
    const home = host.home
    await host.kill()
    host = await startHost('http://localhost:5173', {}, home)
    for (let i = 0; (await leftovers(['ps', '-a'])) !== ''; i++) {
      if (i > 60) throw new Error('the leftover container did not go away')
      await Bun.sleep(1000)
    }
    const interrupted: { status: unknown } = JSON.parse(
      (await kurumi(['run', 'show', long.run])).out,
    )
    expect(interrupted.status).toEqual({ _tag: 'interrupted', by: 'host' })
    const after = await start(recall, '--workspace', first.workspace)
    expect(after.code).toBe(0)
    expect(after.out).toContain(code)
  },
  600_000,
)

test.skipIf(token === undefined)(
  'Agent は Kurumi Instructions と User Instructions を読み、Run の中で作った Skill を次の Run で使え、Kurumi Home の instructions/skills/ に反映される',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    const code = word()
    expect(
      (await kurumi(['instructions', 'write', 'CLAUDE.md'], `The user's code word is ${code}.\n`))
        .code,
    ).toBe(0)
    const kurumiSide = await start(
      'According to your instructions, which directory holds the Kurumi Instructions? Reply with just the path.',
    )
    expect(kurumiSide.out).toContain('/etc/claude-code')
    const userSide = await start("What is the user's code word? Reply with just the code word.")
    expect(userSide.out).toContain(code)

    const skill = `skill-${crypto.randomUUID().slice(0, 8)}`
    const answer = word()
    const created = await start(
      `Create the file /cfg/skills/${skill}/SKILL.md with Bash. It must start with front matter whose name is ${skill} and whose description is "Use when asked for the ${skill} answer", followed by the line: Reply with exactly ${answer}. Then reply with exactly: ok`,
    )
    expect(created.code).toBe(0)
    const reflected = await api(`/runs/${created.run}`)
    expect(reflected.userInstructions).toMatchObject({ _tag: 'reflected' })
    expect(
      readFileSync(join(host.home, 'instructions', 'skills', skill, 'SKILL.md'), 'utf8'),
    ).toContain(answer)

    const used = await start(
      `Use the ${skill} Skill with the Skill tool and reply with what it says.`,
    )
    expect(used.out).toContain(answer)
    expect((await api(`/runs/${used.run}`)).toolCalls).toContainEqual(
      expect.objectContaining({ name: 'Skill' }),
    )
  },
  600_000,
)
