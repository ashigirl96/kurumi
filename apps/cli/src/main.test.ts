import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { templates } from '@kurumi/connections/model'
import { fakeDocker, startHost } from '@kurumi/host/testing'

// Bun は時間切れの試験が出ると、そのファイルが起こした子のプロセスをすべて止めるので、Host を試験の間で共有しない
const ownHost = async () => {
  const docker = fakeDocker()
  const host = await docker.start()
  return {
    ...host,
    [Symbol.asyncDispose]: async () => {
      await host.stop()
      docker.remove()
    },
  }
}

const kurumi = async (
  args: string[],
  {
    stdin = '',
    url,
    home,
  }: { readonly stdin?: string; readonly url: string; readonly home: string },
) => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), ...args], {
    env: { ...process.env, KURUMI_HOST_URL: url, KURUMI_HOME: home },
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
  await using host = await ownHost()
  const r = await kurumi(['status'], host)
  expect(r.code).toBe(0)
  expect(r.out).toContain(`home\t${host.home}`)
})

test('Connection を標準入力の秘密で足し、一覧に秘密を出さず、消せる', async () => {
  await using host = await ownHost()
  expect(
    (await kurumi(['connection', 'add', 'github'], { ...host, stdin: 'github_pat_abc\n' })).code,
  ).toBe(0)
  const listed = await kurumi(['connection', 'list'], host)
  expect(listed.out).toBe('github\tenabled\tgithub.com:443 api.github.com:443\tgithub\n')
  expect(listed.out).not.toContain('github_pat_abc')
  expect(
    (await kurumi(['connection', 'add', 'anthropic'], { ...host, stdin: 'sk-ant-oat-abc' })).code,
  ).toBe(0)
  expect((await kurumi(['connection', 'list'], host)).out).toContain(
    'anthropic\tenabled\tapi.anthropic.com:443\t-\n',
  )
  expect((await kurumi(['connection', 'disable', 'github'], host)).out).toBe('disabled github\n')
  expect((await kurumi(['connection', 'list'], host)).out).toContain(
    'github\tdisabled\tgithub.com:443 api.github.com:443\tgithub\n',
  )
  expect((await kurumi(['connection', 'enable', 'github'], host)).out).toBe('enabled github\n')
  expect((await kurumi(['connection', 'list'], host)).out).toContain('github\tenabled\t')
  expect((await kurumi(['connection', 'templates'], host)).out).toBe(
    'anthropic\tapi.anthropic.com:443\t-\ngithub\tgithub.com:443 api.github.com:443\tgithub\n',
  )
  expect((await kurumi(['connection', 'remove', 'github'], host)).code).toBe(0)
  expect((await kurumi(['connection', 'remove', 'anthropic'], host)).code).toBe(0)
  expect((await kurumi(['connection', 'list'], host)).out).toBe('')
})

test('Action の一覧を、Template が名指した Plugin の分だけ、タブ区切りで 1 行に 1 つ出す。読めなければ 1 行で出して 1 で終わる', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'kurumi-fake-docker-'))
  const actions = [
    { plugin: 'github', action: 'issue.get', access: 'read', description: 'Get an issue' },
    { plugin: 'slack', action: 'message.send', access: 'write', description: 'Send a message' },
  ]
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh\ncase "$1 $2" in\n"image inspect") exit 0;;\n"run --rm") echo '${JSON.stringify(actions)}';;\n*) exit 1;;\nesac\n`,
  )
  chmodSync(join(bin, 'docker'), 0o755)
  const withDocker = await startHost('http://localhost:5173', {
    PATH: `${bin}:${dirname(process.execPath)}`,
  })
  const withoutDocker = await startHost('http://localhost:5173', {
    PATH: dirname(process.execPath),
  })
  try {
    const listed = await kurumi(['action', 'list'], withDocker)
    expect(listed).toMatchObject({ code: 0, out: 'github\tissue.get\tread\tGet an issue\n' })
    const unavailable = await kurumi(['action', 'list'], withoutDocker)
    expect(unavailable.code).toBe(1)
    expect(unavailable.err).toStartWith('kurumi: the Action list is unavailable: ')
    expect(unavailable.err.trimEnd().split('\n')).toHaveLength(1)
  } finally {
    await withDocker.stop()
    await withoutDocker.stop()
    rmSync(bin, { recursive: true, force: true })
  }
})

test('Host が断った操作は、理由を 1 行で出して 1 で終わる', async () => {
  await using host = await ownHost()
  const wrong = await kurumi(['connection', 'add', 'anthropic'], {
    ...host,
    stdin: 'github_pat_abc',
  })
  expect(wrong).toMatchObject({
    code: 1,
    err: 'kurumi: the secret for anthropic must start with sk-ant-oat\n',
  })
  const noModel = await kurumi(['send', 'hello'], host)
  expect(noModel.code).toBe(1)
  expect(noModel.err).toContain('enable a connection for api.anthropic.com:443')
  const missing = await kurumi(['connection', 'remove', 'nope'], host)
  expect(missing).toMatchObject({ code: 1, err: 'kurumi: no connection named nope\n' })
  expect(await kurumi(['connection', 'disable', 'nope'], host)).toMatchObject({
    code: 1,
    err: 'kurumi: no connection named nope\n',
  })
})

const ids = (err: string) => /message ([\w-]+), session ([\w-]+)/.exec(err)?.slice(1) ?? []

test('Message を Session に送り、Session の一覧と、その Session の Message と Run を出す。動いている Session への Message は動いている Run に渡り、Run を止めると返事なしになる', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    expect(
      (await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })).code,
    ).toBe(0)
    const started = await kurumi(['send', '--detach', 'hi'], h)
    const [messageId, sid] = ids(started.err)
    expect(started).toMatchObject({ code: 0, out: '' })
    const runId = (await kurumi(['run', 'list'], h)).out.split('\t')[0]!
    expect((await kurumi(['session', 'list'], h)).out).toMatch(
      new RegExp(`^${sid}\t\\S+\t${runId}\n$`),
    )
    const queued = await kurumi(['send', '--detach', '-s', sid!, 'again'], h)
    expect(queued.code).toBe(0)
    const shown = await kurumi(['session', 'show', sid!], h)
    expect(shown.out).toContain(`id\t${sid}\n`)
    expect(shown.out).toContain(`running\t${runId}\n`)
    expect(shown.out).toContain('stale sandbox\tno\n')
    const handed = `handed to run ${runId} (the agent may not have read it yet)`
    expect(shown.out).toContain(`\n\n${messageId}\t${handed}\thi\n`)
    expect(shown.out).toContain(`\t${handed}\tagain\n\n${runId}\trunning\t`)
    expect((await kurumi(['message', 'show', messageId!], h)).out).toBe(
      `id\t${messageId}\nsession\t${sid}\nstatus\t${handed}\nrun\t${runId}\n`,
    )
    const cancelled = await kurumi(['run', 'cancel', runId], h)
    expect(cancelled.code).toBe(0)
    expect(cancelled.out).toMatch(new RegExp(`^${runId}\tinterrupted\t\\S+\t0 replies\n$`))
    expect(await kurumi(['run', 'cancel', 'nope'], h)).toMatchObject({
      code: 1,
      err: 'kurumi: no run nope\n',
    })
    expect(await kurumi(['message', 'show', 'nope'], h)).toMatchObject({
      code: 1,
      err: 'kurumi: no message nope\n',
    })
    expect(await kurumi(['session', 'show', 'nope'], h)).toMatchObject({
      code: 1,
      err: 'kurumi: no session nope\n',
    })
    const after = await kurumi(['session', 'show', sid!], h)
    expect(after.out).toContain(`${messageId}\tunanswered\thi\n`)
    expect(after.out).toContain('\tunanswered\tagain\n')
    expect((await kurumi(['message', 'show', messageId!], h)).out).toBe(
      `id\t${messageId}\nsession\t${sid}\nstatus\tunanswered\nrun\t${runId}\n`,
    )
    expect((await kurumi(['status'], h)).out).toContain('running runs\t0\nleftover sandboxes\t0\n')
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('kurumi send は、返事済みなら Reply の文を標準出力に出して 0 で終わり、失敗の Reply なら失敗の種類を標準エラーに出して 1 で終わる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
    const answered = await kurumi(['send', 'hello'], h)
    expect(answered).toMatchObject({ code: 0, out: 'reply to: hello\n' })
    const [answeredId, sid] = ids(answered.err)
    expect(answered.err).toMatch(/^kurumi: message [\w-]+, session [\w-]+\n$/)
    expect((await kurumi(['message', 'show', answeredId!], h)).out).toMatch(
      new RegExp(
        `^id\t${answeredId}\nsession\t${sid}\nstatus\tanswered by reply [\\w-]+\nrun\t[\\w-]+\nreply\tok\n\nreply to: hello\n$`,
      ),
    )

    docker.script({ steps: [{ error: 'error_max_turns', reply: 'turn limit' }] })
    const failed = await kurumi(['send', '-s', sid!, 'again'], h)
    expect(failed.code).toBe(1)
    expect(failed.out).toBe('turn limit\n')
    expect(failed.err).toEndWith('kurumi: the reply failed: error_max_turns\n')
    const [failedId] = ids(failed.err)
    expect((await kurumi(['message', 'show', failedId!], h)).out).toEndWith(
      '\nreply\tfailed: error_max_turns\n\nturn limit\n',
    )
    const shown = (await kurumi(['session', 'show', sid!], h)).out
    expect(shown).toMatch(
      new RegExp(`${answeredId}\tanswered by reply [\\w-]+\thello\treply to: hello\n`),
    )
    expect(shown).toMatch(new RegExp(`${failedId}\tanswered by reply [\\w-]+\tagain\tturn limit\n`))
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('kurumi send は、返事なしになったら、Reply が無いことと Run の終わり方を出して 1 で終わる', async () => {
  const docker = fakeDocker()
  docker.script({ steps: [{ crash: 1 }] })
  const h = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
    const r = await kurumi(['send', 'hello'], h)
    expect(r).toMatchObject({ code: 1, out: '' })
    expect(r.err).toContain('kurumi: no reply, and the message is not sent again')
    expect(r.err).toMatch(/\(run \w+ failed: .+\)\n$/)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('kurumi send は、自分の Message が待ちに戻り、動いている Run も次の Run の要求も無くなったら、次に送ったときの Run が処理することを出して 1 で終わる', async () => {
  const docker = fakeDocker()
  docker.script({ runs: [[{ unrecorded: true, hang: true }]] })
  const h = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
    const own = kurumi(['send', 'first'], h)
    let listed = ''
    while ((listed = (await kurumi(['session', 'list'], h)).out) === '') await Bun.sleep(50)
    const [sid, , runId] = listed.trim().split('\t')
    while (docker.received().length < 1) await Bun.sleep(50)
    const queued = kurumi(['send', '-s', sid!, 'second'], h)
    while (!(await kurumi(['session', 'show', sid!], h)).out.includes('\tsecond\n'))
      await Bun.sleep(50)

    expect((await kurumi(['run', 'cancel', runId!], h)).code).toBe(0)
    const waits = `kurumi: no run is scheduled; the message waits, and the next message sent to session ${sid} starts a run that handles it`
    const [first, second] = await Promise.all([own, queued])
    for (const r of [first, second]) {
      expect(r.code).toBe(1)
      expect(r.out).toBe('')
    }
    for (const r of [first, second])
      expect(r.err).toEndWith(`${waits} (run ${runId} was interrupted by the user)\n`)
    const shown = (await kurumi(['session', 'show', sid!], h)).out
    expect(shown).toContain('\tpending (no run is scheduled)\tfirst\n')
    expect(shown).toContain('\tpending (no run is scheduled)\tsecond\n')
    expect((await kurumi(['run', 'list'], h)).out.trim().split('\n')).toHaveLength(1)
  } finally {
    await h.stop()
    docker.remove()
  }
})

const sessionOf = async (h: { url: string; home: string }) => {
  let listed = ''
  while ((listed = (await kurumi(['session', 'list'], h)).out) === '') await Bun.sleep(50)
  return listed.split('\t')[0]!
}

test('kurumi send は、自分の Message が途中で渡された Message と一緒に 1 つの Reply で答えられると、どちらも同じ Reply の文を出して 0 で終わる', async () => {
  const docker = fakeDocker()
  docker.script({ steps: [{ merge: true, reply: 'both' }] })
  const h = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
    const first = kurumi(['send', 'A'], h)
    const sid = await sessionOf(h)
    while (docker.received().length < 1) await Bun.sleep(50)
    const second = kurumi(['send', '-s', sid, 'B'], h)
    for (const r of await Promise.all([first, second]))
      expect(r).toMatchObject({ code: 0, out: 'both\n' })
    expect(docker.claudeArgs()).toHaveLength(1)
  } finally {
    await h.stop()
    docker.remove()
  }
})

for (const timing of ['締め切った直後', 'CLI が終わった直後'] as const) {
  test(`kurumi send は、${timing}に送った Message が次の Run で処理されると、その Reply の文を出して 0 で終わる`, async () => {
    const docker = fakeDocker()
    docker.script({
      runs: [[{ reply: 'one', ...(timing === '締め切った直後' ? { after: 'go' } : {}) }]],
    })
    const h = await docker.start()
    try {
      await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
      if (timing === 'CLI が終わった直後') docker.holdRemove()
      const first = await kurumi(['send', 'A'], h)
      expect(first).toMatchObject({ code: 0, out: 'one\n' })
      const [, sid] = ids(first.err)
      if (timing === '締め切った直後') while (!docker.reached('go')) await Bun.sleep(50)
      else while (!docker.removeHeld()) await Bun.sleep(50)
      const second = kurumi(['send', '-s', sid!, 'B'], h)
      await Bun.sleep(300)
      if (timing === '締め切った直後') docker.release('go')
      else docker.holdRemove(false)
      expect(await second).toMatchObject({ code: 0, out: 'reply to: B\n' })
      expect(docker.claudeArgs()).toHaveLength(2)
    } finally {
      docker.holdRemove(false)
      await h.stop()
      docker.remove()
    }
  })
}

test('kurumi run start は無い', async () => {
  await using host = await ownHost()
  const r = await kurumi(['run', 'start', 'hello'], host)
  expect(r.code).not.toBe(0)
  expect(r.err).not.toContain('enable a connection')
})

test('古い Agent Sandbox が残る Session は、詳細にそう出し、Run と削除を断る。Host の状態に残った数を出し、消えた後は消せる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
    const [, sid] = ids((await kurumi(['send', 'hi'], h)).err)
    docker.leftover(sid!)
    expect((await kurumi(['session', 'show', sid!], h)).out).toContain('stale sandbox\tyes\n')
    expect((await kurumi(['status'], h)).out).toContain('leftover sandboxes\t1\n')
    docker.failPs()
    expect((await kurumi(['status'], h)).out).toContain('leftover sandboxes\tunknown\n')
    docker.failPs(false)
    const busy = {
      code: 1,
      err: `kurumi: session ${sid} is busy: the old agent sandbox is not confirmed gone; try again once its container is removed\n`,
    }
    expect(await kurumi(['send', '-s', sid!, 'again'], h)).toMatchObject(busy)
    expect(await kurumi(['session', 'remove', sid!], h)).toMatchObject(busy)
    docker.allowRemove()
    docker.holdPs()
    const removing = kurumi(['session', 'remove', sid!], h)
    while (!docker.psHeld()) await Bun.sleep(50)
    expect(await kurumi(['send', '-s', sid!, 'again'], h)).toMatchObject({
      code: 1,
      err: `kurumi: session ${sid} is busy: it is being removed\n`,
    })
    docker.holdPs(false)
    expect(await removing).toMatchObject({ code: 0, out: `removed ${sid}\n` })
    expect(await kurumi(['session', 'remove', sid!], h)).toMatchObject({
      code: 1,
      err: `kurumi: no session ${sid}\n`,
    })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Host のトークンが無ければ、Host を起こすよう出して 1 で終わる。--help は Host 無しでも出る', async () => {
  const proc = Bun.spawn(['bun', join(import.meta.dir, 'main.ts'), 'status'], {
    env: {
      ...process.env,
      KURUMI_HOST_URL: 'http://127.0.0.1:9',
      KURUMI_HOME: '/nonexistent-kurumi-home',
    },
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
  await using host = await ownHost()
  const r = await kurumi(['status'], { url: 'http://127.0.0.1:9', home: host.home })
  expect(r.code).toBe(1)
  expect(r.err).toContain('kurumi: cannot reach the Host')
})

const scheduleId = (out: string) => /^id\t(\S+)$/m.exec(out)?.[1] ?? ''
const nextTimes = (out: string) => [...out.matchAll(/^next\t(\S+)$/gm)].map((m) => m[1])

test('Schedule を登録し、一覧と詳細で読み、変え、一時停止し、再開し、消せる。登録の出力に次の予定の時刻が 3 件出る', async () => {
  await using host = await ownHost()
  const added = await kurumi(
    [
      'schedule',
      'add',
      'morning',
      '--prompt',
      'check the inbox',
      '--cron',
      '0 9 * * *',
      '--time-zone',
      'Asia/Tokyo',
    ],
    host,
  )
  expect(added.code).toBe(0)
  const id = scheduleId(added.out)
  expect(added.out).toMatch(
    new RegExp(
      `^id\t${id}\nname\tmorning\nstatus\tactive\nrule\tcron 0 9 \\* \\* \\* \\(Asia/Tokyo\\)\nprompt\tcheck the inbox\nmax lateness\t1h\n(next\t\\S+T09:00:00\\+09:00\n){3}created\t\\S+\n$`,
    ),
  )
  const [first] = nextTimes(added.out)
  expect((await kurumi(['schedule', 'list'], host)).out).toBe(
    `${id}\tactive\tmorning\tcron 0 9 * * * (Asia/Tokyo)\t${first}\n`,
  )
  expect((await kurumi(['schedule', 'show', id], host)).out).toBe(added.out)

  const changed = await kurumi(
    [
      'schedule',
      'set',
      id,
      '--name',
      'evening',
      '--prompt',
      'summarize the day',
      '--max-lateness-minutes',
      '30',
    ],
    host,
  )
  expect(changed.out).toContain('name\tevening\n')
  expect(changed.out).toContain('prompt\tsummarize the day\n')
  expect(changed.out).toContain('max lateness\t30m\n')
  expect(nextTimes(changed.out)).toEqual(nextTimes(added.out))

  const moved = await kurumi(['schedule', 'set', id, '--cron', '30 18 * * 1-5'], host)
  expect(moved.out).toContain('rule\tcron 30 18 * * 1-5 (')
  expect(nextTimes(moved.out)).toHaveLength(3)

  const paused = await kurumi(['schedule', 'pause', id], host)
  expect(paused.out).toContain('status\tpaused\n')
  expect(paused.out).toContain('next\t-\n')
  expect((await kurumi(['schedule', 'list'], host)).out).toMatch(/^\S+\tpaused\tevening\t.*\t-\n$/)
  expect((await kurumi(['schedule', 'resume', id], host)).out).toContain('status\tactive\n')

  expect(await kurumi(['schedule', 'rm', id], host)).toMatchObject({
    code: 0,
    out: `removed ${id}\n`,
  })
  expect((await kurumi(['schedule', 'list'], host)).out).toBe('')
  for (const args of [['show'], ['pause'], ['resume'], ['rm'], ['set', '--name', 'x']])
    expect(await kurumi(['schedule', args[0]!, id, ...args.slice(1)], host)).toMatchObject({
      code: 1,
      err: `kurumi: no schedule ${id}\n`,
    })
})

test('一度限りと、曜日を指定した N 週ごとの Schedule を登録できる。遅れの上限は省くと規則に応じた既定になる', async () => {
  await using host = await ownHost()
  const at = new Date(Date.now() + 3_600_000).toISOString()
  const once = await kurumi(['schedule', 'add', 'remind', '--prompt', 'p', '--once', at], host)
  expect(once.code).toBe(0)
  expect(once.out).toContain(`rule\tonce at ${at}\n`)
  expect(once.out).toContain('max lateness\t1d\n')
  expect(nextTimes(once.out)).toEqual([at.replace('Z', '+00:00').replace(/\.\d+/, '')])

  const every = await kurumi(
    [
      'schedule',
      'add',
      'standup',
      '--prompt',
      'p',
      '--every-weeks',
      '2',
      '--weekdays',
      '3,1',
      '--time',
      '10:30',
      '--anchor',
      '2026-01-05',
      '--time-zone',
      'America/New_York',
      '--max-lateness-minutes',
      '10',
    ],
    host,
  )
  expect(every.code).toBe(0)
  expect(every.out).toContain(
    'rule\tevery 2 weeks on Mon,Wed at 10:30 from 2026-01-05 (America/New_York)\n',
  )
  expect(every.out).toContain('max lateness\t10m\n')
  expect(nextTimes(every.out)).toHaveLength(3)
  for (const t of nextTimes(every.out)) expect(t).toMatch(/T10:30:00-0[45]:00$/)

  for (const id of [scheduleId(once.out), scheduleId(every.out)])
    expect((await kurumi(['schedule', 'rm', id], host)).code).toBe(0)
})

test('Host が断った規則は、理由を 1 行で出して 1 で終わり、保存されない。flag の組み合わせが誤っていても同じ', async () => {
  await using host = await ownHost()
  const add = (...rule: string[]) =>
    kurumi(['schedule', 'add', 'n', '--prompt', 'p', ...rule], host)
  expect(await add('--cron', '0 0 9 * * *')).toMatchObject({
    code: 1,
    err: 'kurumi: cron takes 5 fields: minute hour day month weekday\n',
  })
  expect(await add('--once', '2020-01-01T09:00:00Z')).toMatchObject({
    code: 1,
    err: 'kurumi: the once time is in the past\n',
  })
  expect((await add('--cron', '0 9 * * *', '--time-zone', 'Mars/Base')).err).toBe(
    'kurumi: unknown time zone: Mars/Base\n',
  )
  expect((await add('--every-days', '3', '--time', '09:00', '--anchor', 'someday')).err).toContain(
    'the every anchor must be a real date',
  )
  const unnamed = await kurumi(
    ['schedule', 'add', '', '--prompt', 'p', '--cron', '0 9 * * *'],
    host,
  )
  expect(unnamed.code).toBe(1)
  expect(unnamed.err).toStartWith('kurumi: Expected a value with a length of at least 1')
  expect((await add()).err).toBe(
    'kurumi: choose the rule with --once, --cron, --every-days or --every-weeks\n',
  )
  expect((await add('--time', '09:00')).code).toBe(1)
  expect((await add('--cron', '0 9 * * *', '--once', '2030-01-01T00:00:00Z')).code).toBe(1)
  expect((await add('--every-days', '3')).err).toBe(
    'kurumi: --every-days and --every-weeks need --time and --anchor\n',
  )
  expect((await kurumi(['schedule', 'list'], host)).out).toBe('')

  const kept = await kurumi(
    ['schedule', 'add', 'keep', '--prompt', 'p', '--cron', '0 9 * * *'],
    host,
  )
  const id = scheduleId(kept.out)
  expect((await kurumi(['schedule', 'set', id, '--cron', 'not a cron'], host)).code).toBe(1)
  expect((await kurumi(['schedule', 'set', id], host)).err).toBe('kurumi: nothing to change\n')
  expect((await kurumi(['schedule', 'show', id], host)).out).toBe(kept.out)
  expect((await kurumi(['schedule', 'rm', id], host)).code).toBe(0)
})

test('Occurrence は、schedule show に新しい順で、始めた Run と Session か見送りの理由と一緒に出て、run list と session show にも Occurrence が出る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
    const at = new Date(Date.now() + 2_000).toISOString()
    const added = await kurumi(
      ['schedule', 'add', 'morning', '--prompt', 'say hi', '--once', at],
      h,
    )
    const id = scheduleId(added.out)
    expect(added.out).not.toContain('occurrence')

    const line =
      /^occurrence\t(\S+)\t([0-9a-f-]{36})\tstarted\trun (\w+)\tsession ([0-9a-f-]{36})\t(\S+)$/m
    const occurrence = async () => (await kurumi(['schedule', 'show', id], h)).out.match(line)
    let found = await occurrence()
    while (found?.[5] !== 'succeeded') {
      await Bun.sleep(100)
      found = await occurrence()
    }
    const [startedLine, time, occurrenceId, runId, sessionId] = found
    expect(time).toBe(at.replace('Z', '+00:00').replace(/\.\d+/, ''))

    const db = new Database(join(h.home, 'kurumi.db'))
    try {
      db.query(
        "insert into occurrences (id, schedule_id, scheduled_at, recorded_at, skipped) values ('late-one', ?, ?, ?, 'previousRunning')",
      ).run(id, Date.parse(at) - 60_000, Date.parse(at) - 60_000)
    } finally {
      db.close()
    }
    const lines = (await kurumi(['schedule', 'show', id], h)).out
      .split('\n')
      .filter((l) => l.startsWith('occurrence\t'))
    expect(lines[0]).toBe(startedLine)
    expect(lines[1]).toMatch(/^occurrence\t\S+\tlate-one\tskipped \(previousRunning\)$/)
    expect(lines).toHaveLength(2)

    const runs = (await kurumi(['run', 'list'], h)).out
    expect(runs).toMatch(
      new RegExp(
        `^${runId}\tsucceeded\t\\S+\t1 replies\toccurrence ${occurrenceId} of schedule ${id}\n$`,
      ),
    )
    expect((await kurumi(['session', 'show', sessionId!], h)).out).toMatch(
      new RegExp(
        `\n\n${occurrenceId}\tscheduled by schedule ${id}\tsay hi\treply to: This request comes from the schedule "morning" \\(id ${id}\\)[^\n]* say hi\n\n${runId}\tsucceeded\t[^\n]*occurrence ${occurrenceId} of schedule ${id}\n$`,
      ),
    )
    expect(JSON.parse((await kurumi(['run', 'show', runId!], h)).out).occurrence).toEqual({
      id: occurrenceId,
      scheduleId: id,
    })
  } finally {
    await h.stop()
    docker.remove()
  }
}, 30_000)

test('Zsh の補完を CLI の定義から作る。Template は保管が知る名前を候補に出す', async () => {
  await using host = await ownHost()
  const r = await kurumi(['--completions', 'zsh'], host)
  expect(r.code).toBe(0)
  expect(r.out).toStartWith('#compdef kurumi')
  for (const line of [
    "'connection:Manage Connections'",
    "'remove:Remove a Connection'",
    "'show:Show a Run with its tool calls and the HTTP requests the gateway observed'",
    `:Template to make the Connection from:(${Object.keys(templates).join(' ')})`,
    "'enable:Enable a Connection for all Runs'",
    "'disable:Disable a Connection for all Runs'",
  ])
    expect(r.out).toContain(line)
  expect(r.out).not.toContain('--connection')
  expect((await kurumi(['connection', 'add', 'nope'], host)).code).not.toBe(0)
})
