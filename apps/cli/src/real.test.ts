import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Request, Run, SessionDetail, ToolCall } from '@kurumi/host-api'
import { dockerLabel, startHost } from '@kurumi/host/testing'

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

const start = async (text: string, ...args: string[]) => {
  const r = await kurumi(['send', ...args, text])
  const [, message = '', session = ''] = /message ([\w-]+), session ([\w-]+)/.exec(r.err) ?? []
  const run = await runOf(message)
  if (run !== '' && !args.includes('--detach'))
    for (let i = 0; (await api(`/runs/${run}`)).status._tag === 'running'; i++) {
      if (i > 600) throw new Error('the run did not finish')
      await Bun.sleep(100)
    }
  return { ...r, run, session, message }
}

const transcriptOf = (session: string) =>
  join(host.home, 'sessions', session, 'projects', 'kurumi', `${session}.jsonl`)

/** CLI の起動を待たずに Host API を呼ぶ */
const apiJson = async (path: string, method = 'GET') =>
  JSON.parse(
    await (
      await fetch(`${host.url}/api${path}`, {
        method,
        headers: { authorization: `Bearer ${host.token}` },
      })
    ).text(),
  )

const api = (path: string, method = 'GET'): Promise<Run> => apiJson(path, method)

const runOf = async (message: string) => {
  const { status }: Request = await apiJson(`/messages/${message}`)
  return status._tag === 'pending' ? '' : status.runId
}

const statusOf = async (message: string) => {
  const m: Request = await apiJson(`/messages/${message}`)
  return m.status
}

const runCount = async () => {
  const runs: Run[] = await apiJson('/runs')
  return runs.length
}

const readUuids = (session: string) =>
  readFileSync(transcriptOf(session), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line): { type: string; uuid: string } => JSON.parse(line))
    .filter((row) => row.type === 'user')
    .map((row) => row.uuid)

/** 共有の ~/workspace に前の試験の Agent が書いたファイルを、この試験の Agent が読まないよう、自分の Kurumi Home の Host で流す */
const withFreshHost = async (run: () => Promise<void>) => {
  const shared = host
  host = await startHost()
  try {
    await run()
  } finally {
    await host.stop()
    host = shared
  }
}

const word = () => `kurumi-${crypto.randomUUID().slice(0, 8)}`
const remember = (w: string) => `Remember this code word: ${w}. Reply with exactly: ok`
const recall = 'What code word did I ask you to remember? Reply with just the code word.'

const leftovers = async () => {
  const proc = Bun.spawn(
    ['docker', 'ps', '-a', '-q', '--filter', `label=${dockerLabel(host.home)}`],
    {
      stdout: 'pipe',
    },
  )
  return (await new Response(proc.stdout).text()).trim()
}

test.skipIf(token === undefined)(
  'CLI から始めた Run を Host が本物の Claude Code で最後まで動かし、コンテナを残さない',
  async () => {
    expect((await kurumi(['connection', 'add', 'anthropic'], token)).code).toBe(0)
    expect((await kurumi(['grant', 'add', 'anthropic'])).code).toBe(0)
    const r = await start(
      'Write the word kurumi-ok into ~/workspace/answer.txt with the Bash tool, then reply with exactly: kurumi-ok',
    )
    expect(r.code).toBe(0)
    expect(r.out).toContain('kurumi-ok')
    const run: { toolCalls: ToolCall[] } = JSON.parse((await kurumi(['run', 'show', r.run])).out)
    expect(await Bun.file(join(host.home, 'agent', 'workspace', 'answer.txt')).text()).toContain(
      'kurumi-ok',
    )
    expect(run.toolCalls).toContainEqual(
      expect.objectContaining({
        name: 'Bash',
        input: expect.objectContaining({ command: expect.stringContaining('answer.txt') }),
        result: expect.objectContaining({ isError: false }),
      }),
    )
    expect(await leftovers()).toBe('')
  },
  300_000,
)

test.skipIf(token === undefined)(
  'anthropic の Connection だけの Run で、Agent が WebFetch で公開のページの題名を読む',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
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
    await kurumi(['grant', 'add', 'anthropic'])
    expect((await kurumi(['connection', 'add', 'github'], githubPat)).code).toBe(0)
    expect((await kurumi(['grant', 'add', 'github'])).code).toBe(0)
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
      const r = await start(
        `Using only the Actions listed in your rules, read issue #${issue.number} of ${sandboxRepo}, then add a comment to it whose body is exactly: ${marker}. Reply with exactly: done`,
      )
      expect(r.code).toBe(0)
      const run: {
        events: { kind: string; host?: string }[]
        toolCalls: ToolCall[]
      } = JSON.parse((await kurumi(['run', 'show', r.run])).out)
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
  'Agent が案内だけを頼りに kurumi Plugin で Schedule を登録し、Host API に同じ Schedule が出る',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const marker = `kurumi-schedule-${crypto.randomUUID().slice(0, 8)}`
    const r = await start(
      `Using only the Actions listed in your rules, add a Schedule named ${marker} that runs once on 2030-01-01 at 09:00 Asia/Tokyo with the prompt "Say hello". Reply with exactly: done`,
    )
    expect(r.code).toBe(0)
    const schedules: { id: string; name: string; rule: { kind: string } }[] =
      await apiJson('/schedules')
    const added = schedules.find((s) => s.name === marker)
    try {
      expect(added?.rule.kind).toBe('once')
      const run: { events: { kind: string; connection?: string }[]; toolCalls: ToolCall[] } =
        JSON.parse((await kurumi(['run', 'show', r.run])).out)
      expect(run.toolCalls).toContainEqual(
        expect.objectContaining({
          name: 'Bash',
          input: expect.objectContaining({ command: expect.stringContaining('kurumi.schedules') }),
        }),
      )
      expect(run.events).toContainEqual(
        expect.objectContaining({ kind: 'sent', connection: 'kurumi.internal' }),
      )
    } finally {
      if (added !== undefined) await apiJson(`/schedules/${added.id}`, 'DELETE').catch(() => {})
    }
  },
  300_000,
)

test.skipIf(token === undefined)(
  'Agent が kurumi Plugin の messages.send で出した Remark が、Credential Gateway と Internal API を通って、その Run の Session に Reply より前に記録される',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const marker = `kurumi-remark-${crypto.randomUUID().slice(0, 8)}`
    const r = await start(
      `Using only the Actions listed in your rules, send a Remark whose text is exactly ${marker}. Then reply with exactly: done`,
    )
    expect(r.code).toBe(0)
    const detail: SessionDetail = await apiJson(`/sessions/${r.session}`)
    expect(detail.messages.map((m) => [m._tag, m._tag === 'remark' ? m.runId : m.text])).toEqual([
      ['request', expect.stringContaining(marker)],
      ['remark', r.run],
      ['reply', expect.any(String)],
    ])
    const remark = detail.messages[1]!
    expect(remark.text).toContain(marker)
    const run: Run = JSON.parse((await kurumi(['run', 'show', r.run])).out)
    expect(run.remarks).toEqual(detail.messages.filter((m) => m._tag === 'remark'))
    expect(run.toolCalls).toContainEqual(
      expect.objectContaining({
        name: 'Bash',
        input: expect.objectContaining({ command: expect.stringContaining('kurumi.messages') }),
      }),
    )
    expect(run.events).toContainEqual(
      expect.objectContaining({
        kind: 'sent',
        connection: 'kurumi.internal',
        method: 'POST',
        path: '/api/messages',
        status: 201,
      }),
    )
  },
  300_000,
)

test.skipIf(token === undefined)(
  '同じ Session の 2 つ目の Run の Agent が、1 つ目の Run で伝えた言葉を答え、1 つ目の Run のファイルを ~/session で読める',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const code = word()
    const content = word()
    const first = await start(
      `Remember this code word: ${code}. Also write the text ${content} into ~/session/note.txt with the Bash tool. Reply with exactly: ok`,
    )
    expect(first.code).toBe(0)
    const second = await start(
      'What code word did I ask you to remember? Also read ~/session/note.txt with the Bash tool. Reply with the code word, a space, and the content of the file.',
      '--session',
      first.session,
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
    await kurumi(['grant', 'add', 'anthropic'])
    const removed = await start(remember(word()))
    expect(removed.code).toBe(0)
    rmSync(transcriptOf(removed.session))
    const afterRemoval = await start(recall, '--session', removed.session)
    expect(afterRemoval.code).toBe(1)
    expect(afterRemoval.err).toContain('transcript is lost')

    const stripped = await start(remember(word()))
    expect(stripped.code).toBe(0)
    const path = transcriptOf(stripped.session)
    const lines = readFileSync(path, 'utf8').split('\n')
    const kept = lines.filter((l) => !/"type":"(user|assistant)"/.test(l))
    expect(kept.length).toBeLessThan(lines.length)
    writeFileSync(path, kept.join('\n'))
    const afterStrip = await start(recall, '--session', stripped.session)
    expect(afterStrip.code).toBe(1)
    expect(afterStrip.err).toContain('transcript is lost')
  },
  600_000,
)

test.skipIf(token === undefined)(
  'コンパクションの後も、前の Run の uuid が会話記録に残り、同じ Session の Run が続く',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const code = word()
    const first = await start(remember(code))
    expect(first.code).toBe(0)
    const compacted = await start('/compact', '--session', first.session)
    expect(compacted.code).toBe(0)
    expect(readFileSync(transcriptOf(first.session), 'utf8')).toContain('compact_boundary')
    const after = await start(recall, '--session', first.session)
    expect(after.code).toBe(0)
    expect(after.out).toContain(code)
    const again = await start('Reply with exactly: still-ok', '--session', first.session)
    expect(again.code).toBe(0)
    expect(again.out).toContain('still-ok')
  },
  600_000,
)

test.skipIf(token === undefined)(
  '新しい Session の Run の Agent は、前の Session で伝えた言葉を答えられず、前の Session が ~/workspace に書いたファイルは読める',
  () =>
    withFreshHost(async () => {
      await kurumi(['connection', 'add', 'anthropic'], token)
      await kurumi(['grant', 'add', 'anthropic'])
      const code = word()
      const content = word()
      const file = `${word()}.txt`
      const first = await start(
        `Remember this code word: ${code}. Do not write the code word into any file. Write the text ${content} into ~/workspace/${file} with the Bash tool. Reply with exactly: ok`,
      )
      expect(first.code).toBe(0)
      const after = await start(
        `What code word did I ask you to remember? Also read ~/workspace/${file} with the Bash tool. Reply with the code word (or none if you do not know it), a space, and the content of the file.`,
      )
      expect(after.code).toBe(0)
      expect(after.session).not.toBe(first.session)
      expect(after.out).not.toContain(code)
      expect(after.out).toContain(content)
    }),
  600_000,
)

test.skipIf(token === undefined)(
  '2 つの Session の Run が同時に動き、それぞれの次の Run が自分の Session の言葉だけを答え、片方が ~/workspace に書いたファイルをもう片方が読める',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const [codeA, codeB, content] = [word(), word(), word()]
    const file = `${word()}.txt`
    const [a, b] = await Promise.all([
      start(
        `Remember this code word: ${codeA}. Write the text ${content} into ~/workspace/${file} and then run \`sleep 15\` with the Bash tool. Reply with exactly: ok`,
      ),
      start(
        `Remember this code word: ${codeB}. Run \`sleep 15\` with the Bash tool. Reply with exactly: ok`,
      ),
    ])
    expect([a.code, b.code]).toEqual([0, 0])
    expect(a.session).not.toBe(b.session)
    const [ra, rb] = await Promise.all([api(`/runs/${a.run}`), api(`/runs/${b.run}`)])
    expect(ra.startedAt).toBeLessThan(rb.finishedAt!)
    expect(rb.startedAt).toBeLessThan(ra.finishedAt!)

    const [nextA, nextB] = await Promise.all([
      start(recall, '--session', a.session),
      start(
        `What code word did I ask you to remember? Also read ~/workspace/${file} with the Bash tool. Reply with the code word, a space, and the content of the file.`,
        '--session',
        b.session,
      ),
    ])
    expect(nextA.code).toBe(0)
    expect(nextA.out).toContain(codeA)
    expect(nextA.out).not.toContain(codeB)
    expect(nextB.code).toBe(0)
    expect(nextB.out).toContain(codeB)
    expect(nextB.out).not.toContain(codeA)
    expect(nextB.out).toContain(content)
  },
  600_000,
)

test.skipIf(token === undefined)(
  'ツールの呼び出しの途中で止めた Run の後の Run が、同じ Session の会話を続け、呼び出しが途中で終わったことを答える',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const code = word()
    const first = await start(remember(code))
    expect(first.code).toBe(0)
    const long = await start(
      'Run `sleep 120 && echo slept` with the Bash tool, then reply with exactly: done',
      '--session',
      first.session,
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
    expect(await leftovers()).toBe('')
    const shown: { status: unknown } = JSON.parse((await kurumi(['run', 'show', long.run])).out)
    expect(shown.status).toEqual({ _tag: 'interrupted', by: 'user' })

    const after = await start(
      'What code word did I ask you to remember? Did the sleep command in the previous turn print "slept"? Reply with the code word, a space, and then yes if it printed "slept", or no if it was cut off or you do not know.',
      '--session',
      first.session,
    )
    expect(after.code).toBe(0)
    expect(after.session).toBe(first.session)
    expect(after.out).toContain(code)
    expect(after.out.toLowerCase()).toMatch(/\bno\b/)
  },
  600_000,
)

test.skipIf(token === undefined)(
  'ツールの呼び出しの途中で止めると、Agent が読んだ Message は返事なしに、待っていた Message は待ちに戻り、止めた後に Run は始まらず、次の Message で待ちの Message も処理される',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const code = word()
    const first = await start(remember(code))
    expect(first.code).toBe(0)
    const long = await start(
      'Run `sleep 120 && echo slept` with the Bash tool, then reply with exactly: done',
      '--session',
      first.session,
      '--detach',
    )
    for (let i = 0; (await api(`/runs/${long.run}`)).toolCalls.length === 0; i++) {
      if (i > 1200) throw new Error('the agent did not call a tool')
      await Bun.sleep(100)
    }
    const queued = await start(
      'Reply with exactly: queued-ok',
      '--session',
      first.session,
      '--detach',
    )
    expect(await statusOf(queued.message)).toEqual({ _tag: 'delivered', runId: long.run })
    const before = await runCount()

    const cancelled = await kurumi(['run', 'cancel', long.run])
    expect(cancelled.out).toStartWith(`${long.run}\tinterrupted\t`)
    // close() だけで止めた CLI は、この印を会話記録に書かない
    expect(readFileSync(transcriptOf(first.session), 'utf8')).toContain(
      '[Request interrupted by user',
    )
    expect(await statusOf(long.message)).toEqual({ _tag: 'unanswered', runId: long.run })
    expect(await statusOf(queued.message)).toEqual({ _tag: 'pending', scheduled: false })
    expect(readUuids(first.session)).toContain(long.message)
    await Bun.sleep(3000)
    expect(await runCount()).toBe(before)
    expect(await leftovers()).toBe('')

    const after = await start(recall, '--session', first.session)
    expect(after.code).toBe(0)
    expect(after.out).toContain(code)
    expect((await statusOf(queued.message))._tag).toBe('answered')
    expect(readUuids(first.session).filter((u) => u === long.message)).toHaveLength(1)
    expect(readUuids(first.session).filter((u) => u === queued.message)).toHaveLength(1)
  },
  600_000,
)

test.skipIf(token === undefined)(
  'Run の最中に kurumi send -s で足した Message に、同じ Run の中で Reply が返り、新しい Run は始まらない',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const first = await start(
      'Run `sleep 10 && echo slept` with the Bash tool, then reply with the word first-done.',
      '--detach',
    )
    expect(first.code).toBe(0)
    for (let i = 0; (await api(`/runs/${first.run}`)).toolCalls.length === 0; i++) {
      if (i > 1200) throw new Error('the agent did not call a tool')
      await Bun.sleep(100)
    }
    const before = await runCount()

    const added = await kurumi([
      'send',
      '-s',
      first.session,
      'Also reply with the word second-done.',
    ])
    expect(added.code).toBe(0)
    expect(added.out).toContain('second-done')
    const [, message = ''] = /message ([\w-]+), session/.exec(added.err) ?? []
    expect(await runCount()).toBe(before)
    for (const id of [first.message, message]) {
      const m: Request = await apiJson(`/messages/${id}`)
      expect(m.status).toMatchObject({ _tag: 'answered', runId: first.run })
    }
    for (let i = 0; (await api(`/runs/${first.run}`)).status._tag === 'running'; i++) {
      if (i > 600) throw new Error('the run did not finish')
      await Bun.sleep(100)
    }
    const run = await api(`/runs/${first.run}`)
    expect(run.status).toEqual({ _tag: 'succeeded' })
    expect(run.replies.flatMap((r) => r.requestIds)).toEqual(
      expect.arrayContaining([first.message, message]),
    )
  },
  600_000,
)

test.skipIf(token === undefined)(
  '発言が流れた直後に止めた Run の後も、同じ Session の Run は会話記録の消失で失敗しない',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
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
    const after = await start('Reply with exactly: still-ok', '--session', run.session)
    expect(after.err).not.toContain('transcript is lost')
    expect(after.code).toBe(0)
  },
  600_000,
)

const toolCallsOf = async (run: string) => (await api(`/runs/${run}`)).toolCalls

const addConnections = async () => {
  await kurumi(['connection', 'add', 'anthropic'], token)
  await kurumi(['grant', 'add', 'anthropic'])
  // 足し済みなら断られるだけで、秘密は検証されないので、Action の案内を出すだけなら偽の PAT でよい
  await kurumi(['connection', 'add', 'github'], githubPat ?? 'github_pat_dummy')
  await kurumi(['grant', 'add', 'github'])
}

test.skipIf(token === undefined)(
  'Agent が、Kurumi の基本の指示、重ねた Action の案内、~/CLAUDE.md を、ツールを使わずに読んでいる',
  async () => {
    await addConnections()
    const code = word()
    const claudeMd = join(host.home, 'agent', 'CLAUDE.md')
    mkdirSync(join(host.home, 'agent'), { recursive: true })
    writeFileSync(claudeMd, `The user code word is ${code}.\n`)
    try {
      const r = await start(
        'Without using any tools, answer from the instructions you were given. Line 1: the word readonly if /etc/claude-code is read-only for you, otherwise writable. Line 2: every Action in your rules, as plugin.action, comma separated. Line 3: the user code word.',
      )
      expect(r.code).toBe(0)
      expect(r.out).toContain('readonly')
      expect(r.out).toContain('github.issue.get')
      expect(r.out).toContain(code)
      expect(await toolCallsOf(r.run)).toEqual([])
    } finally {
      rmSync(claudeMd, { force: true })
    }
  },
  300_000,
)

test.skipIf(token === undefined)(
  'Run の中で Agent が書いた ~/CLAUDE.md と Skill は、同じ Session の次の Run と、新しい Session の Run で効く',
  async () => {
    await addConnections()
    const [code, skill] = [word(), `${word()}-skill`]
    const agentHome = join(host.home, 'agent')
    try {
      const first = await start(
        `With the Bash tool, append the line "The user code word is ${code}." to ~/CLAUDE.md, and create ~/.claude/skills/${skill}/SKILL.md with the frontmatter fields name: ${skill} and description: Greets the user. followed by a one line body. Reply with exactly: ok`,
      )
      expect(first.code).toBe(0)
      const ask =
        'Without using any tools, reply with the user code word from your project instructions, a space, and the name of the Skill whose name ends with -skill that you can see in your available Skills.'
      const [next, fresh] = await Promise.all([start(ask, '--session', first.session), start(ask)])
      for (const r of [next, fresh]) {
        expect(r.code).toBe(0)
        expect(r.out).toContain(code)
        expect(r.out).toContain(skill)
      }
      expect(fresh.session).not.toBe(first.session)
    } finally {
      rmSync(join(agentHome, 'CLAUDE.md'), { force: true })
      rmSync(join(agentHome, '.claude'), { recursive: true, force: true })
    }
  },
  600_000,
)

test.skipIf(token === undefined)(
  '同時に動く 2 つの Session の Run は同じ Action の案内を読み、Grant を外すと、次の Run からはその Plugin の Action を読まず、kurumi の Action は読み続ける',
  async () => {
    await addConnections()
    const ask =
      'Without using any tools, list every Action in your rules as plugin.action, comma separated.'
    try {
      const enabled = await Promise.all([start(ask), start(ask)])
      expect(enabled.map((r) => r.code)).toEqual([0, 0])
      for (const r of enabled) expect(r.out).toContain('github.issue.get')
      for (const r of enabled) expect(r.out).toContain('kurumi.schedules.add')
      expect(enabled[0].session).not.toBe(enabled[1].session)

      expect((await kurumi(['grant', 'remove', 'github'])).code).toBe(0)
      const disabled = await start(ask)
      expect(disabled.code).toBe(0)
      expect(disabled.out).toContain('kurumi.schedules.add')
      expect(disabled.out).not.toContain('github')
      expect(await toolCallsOf(disabled.run)).toEqual([])
    } finally {
      await kurumi(['grant', 'add', 'github'])
    }
  },
  600_000,
)

test.skipIf(token === undefined || githubPat === undefined)(
  'github の Connection が有効なまま Plugin を無効にすると、Agent は Bash の gh と git で kurumi-sandbox に届くが、codemode に github は無い',
  async () => {
    await addConnections()
    try {
      expect((await kurumi(['grant', 'plugin', 'disable', 'github'])).code).toBe(0)
      const r = await start(
        `With Bash, run these three commands one at a time, and reply with their outputs, one per line, and nothing else: gh api repos/${sandboxRepo} --jq .private ; git ls-remote https://github.com/${sandboxRepo} HEAD ; codemode exec 'return typeof github'`,
      )
      expect(r.code).toBe(0)
      // 非公開のリポジトリは、認証が付いたときだけ読める
      expect(r.out).toContain('true')
      expect(r.out).toMatch(/\b[0-9a-f]{40}\b/)
      expect(r.out).toContain('undefined')
      const run: { events: { kind: string; host?: string }[] } = JSON.parse(
        (await kurumi(['run', 'show', r.run])).out,
      )
      for (const h of ['api.github.com', 'github.com'])
        expect(run.events).toContainEqual(expect.objectContaining({ kind: 'sent', host: h }))
    } finally {
      await kurumi(['grant', 'plugin', 'enable', 'github'])
    }
  },
  300_000,
)

// Host を起こし直すので、最後に置く
test.skipIf(token === undefined)(
  'Host を Run の途中で kill -9 で止めて起こし直すと、残ったコンテナが消えた後、同じ Session の次の Run が前の会話を覚えている',
  async () => {
    await kurumi(['connection', 'add', 'anthropic'], token)
    await kurumi(['grant', 'add', 'anthropic'])
    const code = word()
    const first = await start(remember(code))
    expect(first.code).toBe(0)
    const long = await start(
      'Run `sleep 120` with the Bash tool, then reply with exactly: done',
      '--session',
      first.session,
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
    for (let i = 0; (await leftovers()) !== ''; i++) {
      if (i > 60) throw new Error('the leftover container did not go away')
      await Bun.sleep(1000)
    }
    const interrupted: { status: unknown } = JSON.parse(
      (await kurumi(['run', 'show', long.run])).out,
    )
    expect(interrupted.status).toEqual({ _tag: 'interrupted', by: 'host' })
    expect(await statusOf(long.message)).toEqual({ _tag: 'unanswered', runId: long.run })
    const after = await start(recall, '--session', first.session)
    expect(after.code).toBe(0)
    expect(after.out).toContain(code)
  },
  600_000,
)
