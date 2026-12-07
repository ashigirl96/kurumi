import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { templates } from '@kurumi/connections/model'
import { fakeDocker, startHost } from '@kurumi/host/testing'

let host: Awaited<ReturnType<typeof startHost>>
beforeAll(async () => {
  host = await startHost()
})
afterAll(() => host.stop())

const kurumi = async (args: string[], { stdin = '', url = host.url, home = host.home } = {}) => {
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
  const r = await kurumi(['status'])
  expect(r.code).toBe(0)
  expect(r.out).toContain(`home\t${host.home}`)
})

test('Connection を標準入力の秘密で足し、一覧に秘密を出さず、消せる', async () => {
  expect((await kurumi(['connection', 'add', 'github'], { stdin: 'github_pat_abc\n' })).code).toBe(
    0,
  )
  const listed = await kurumi(['connection', 'list'])
  expect(listed.out).toBe('github\tgithub.com:443 api.github.com:443\tgithub\n')
  expect(listed.out).not.toContain('github_pat_abc')
  expect((await kurumi(['connection', 'add', 'anthropic'], { stdin: 'sk-ant-oat-abc' })).code).toBe(
    0,
  )
  expect((await kurumi(['connection', 'list'])).out).toContain('api.anthropic.com:443\t-\n')
  expect((await kurumi(['connection', 'templates'])).out).toBe(
    'anthropic\tapi.anthropic.com:443\t-\ngithub\tgithub.com:443 api.github.com:443\tgithub\n',
  )
  expect((await kurumi(['connection', 'remove', 'github'])).code).toBe(0)
  expect((await kurumi(['connection', 'remove', 'anthropic'])).code).toBe(0)
  expect((await kurumi(['connection', 'list'])).out).toBe('')
})

test('Denied Host を足し、置き換え、消し、名前でない入力は 1 で終わる', async () => {
  expect((await kurumi(['denied-host', 'add', 'A.example.test'])).code).toBe(0)
  expect((await kurumi(['denied-host', 'add', 'b.example.test'])).code).toBe(0)
  expect((await kurumi(['denied-host', 'replace', 'a.example.test', 'c.example.test'])).code).toBe(
    0,
  )
  expect((await kurumi(['denied-host', 'list'])).out).toBe('c.example.test\nb.example.test\n')
  expect((await kurumi(['denied-host', 'remove', 'c.example.test'])).code).toBe(0)
  expect((await kurumi(['denied-host', 'list'])).out).toBe('b.example.test\n')
  const bad = await kurumi(['denied-host', 'add', 'not a host'])
  expect(bad.code).toBe(1)
  expect(bad.err).toContain('not a host name or IP address')
  expect((await kurumi(['denied-host', 'remove', 'b.example.test'])).code).toBe(0)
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

test('Run を Workspace で続け、Workspace の一覧と、Session ごとにまとめた Run を出す。動いている Workspace への Run は断る', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    expect(
      (await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })).code,
    ).toBe(0)
    const started = await kurumi(['run', 'start', '--detach', '-c', 'anthropic', 'hi'], h)
    const [, runId, ws, sid] =
      /run (\w+), workspace (\w+), session ([\w-]+)/.exec(started.err) ?? []
    expect(started.code).toBe(0)
    expect((await kurumi(['workspace', 'list'], h)).out).toMatch(
      new RegExp(`^${ws}\t${sid}\t\\S+\t${runId}\n$`),
    )
    const shown = await kurumi(['workspace', 'show', ws!], h)
    expect(shown.out).toContain(`session\t${sid}\n`)
    expect(shown.out).toContain('stale sandbox\tno\n')
    expect(shown.out).toContain(`\nsession ${sid} (active)\n${runId}\trunning\t`)
    expect(await kurumi(['run', 'start', '-w', ws!, '-c', 'anthropic', 'again'], h)).toMatchObject({
      code: 1,
      err: `kurumi: workspace ${ws} is busy: run ${runId} is running\n`,
    })
    const cancelled = await kurumi(['run', 'cancel', runId!], h)
    expect(cancelled.code).toBe(0)
    expect(cancelled.out).toMatch(new RegExp(`^${runId}\tinterrupted\t\\S+\thi\n$`))
    expect(await kurumi(['run', 'cancel', 'nope'], h)).toMatchObject({
      code: 1,
      err: 'kurumi: no run nope\n',
    })
    expect(
      (await kurumi(['run', 'start', '--detach', '-w', ws!, '-c', 'anthropic', 'again'], h)).code,
    ).toBe(0)
    expect(await kurumi(['workspace', 'show', 'nope'], h)).toMatchObject({
      code: 1,
      err: 'kurumi: no workspace nope\n',
    })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('古い Agent Sandbox が残る Workspace は、詳細にそう出し、Run と削除を断る。消えた後は消せる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
    const [, ws] =
      /workspace (\w+)/.exec((await kurumi(['run', 'start', '-c', 'anthropic', 'hi'], h)).err) ?? []
    docker.leftover(ws!)
    expect((await kurumi(['workspace', 'show', ws!], h)).out).toContain('stale sandbox\tyes\n')
    const busy = {
      code: 1,
      err: `kurumi: workspace ${ws} is busy: the old agent sandbox is not confirmed gone; try again once its container is removed\n`,
    }
    expect(await kurumi(['run', 'start', '-w', ws!, '-c', 'anthropic', 'again'], h)).toMatchObject(
      busy,
    )
    expect(await kurumi(['workspace', 'remove', ws!], h)).toMatchObject(busy)
    docker.allowRemove()
    docker.holdPs()
    const removing = kurumi(['workspace', 'remove', ws!], h)
    while (!docker.psHeld()) await Bun.sleep(50)
    expect(await kurumi(['run', 'start', '-w', ws!, '-c', 'anthropic', 'again'], h)).toMatchObject({
      code: 1,
      err: `kurumi: workspace ${ws} is busy: it is being removed\n`,
    })
    docker.holdPs(false)
    expect(await removing).toMatchObject({ code: 0, out: `removed ${ws}\n` })
    expect(await kurumi(['workspace', 'remove', ws!], h)).toMatchObject({
      code: 1,
      err: `kurumi: no workspace ${ws}\n`,
    })
  } finally {
    await h.stop()
    docker.remove()
  }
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

test('Workspace をリセットすると新しい Session を出し、前の Run は古い Session の下に出す', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })
    const started = await kurumi(['run', 'start', '-c', 'anthropic', 'hi'], h)
    const [, runId, ws, sid] =
      /run (\w+), workspace (\w+), session ([\w-]+)/.exec(started.err) ?? []
    const reset = await kurumi(['workspace', 'reset', ws!], h)
    expect(reset.code).toBe(0)
    const [, next] = new RegExp(`^reset ${ws}, session ([\\w-]+)\n$`).exec(reset.out) ?? []
    expect(next).toMatch(/^[0-9a-f-]{36}$/)
    expect(next).not.toBe(sid)
    const shown = (await kurumi(['workspace', 'show', ws!], h)).out
    expect(shown).toContain(`\nsession ${next} (active)\n\nsession ${sid}\n${runId}\tfailed\t`)
    expect(await kurumi(['workspace', 'reset', 'nope'], h)).toMatchObject({
      code: 1,
      err: 'kurumi: no workspace nope\n',
    })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Zsh の補完を CLI の定義から作る。Template は保管が知る名前を候補に出す', async () => {
  const r = await kurumi(['--completions', 'zsh'])
  expect(r.code).toBe(0)
  expect(r.out).toStartWith('#compdef kurumi')
  for (const line of [
    "'connection:Manage Connections'",
    "'remove:Remove a Connection'",
    "'show:Show a Run with its tool calls and the HTTP requests the gateway observed'",
    `:Template to make the Connection from:(${Object.keys(templates).join(' ')})`,
    "'*--connection[Connection the Run may use (repeatable)]:value:'",
  ])
    expect(r.out).toContain(line)
  expect((await kurumi(['connection', 'add', 'nope'])).code).not.toBe(0)
})

test('User Instructions を標準入力で書き、hash で衝突を断りながら読み、消せる。Kurumi Instructions を読める。Run の詳細に反映の結果が出る', async () => {
  const docker = fakeDocker()
  docker.agentScript('echo agent > "$cfg/CLAUDE.md"')
  const h = await docker.start()
  try {
    const kurumiInstructions = await kurumi(['instructions', 'kurumi'], h)
    expect(kurumiInstructions.code).toBe(0)
    expect(kurumiInstructions.out).toContain('==> CLAUDE.md <==\n')
    expect(kurumiInstructions.out).toContain('/etc/claude-code')

    const wrote = await kurumi(['instructions', 'write', 'CLAUDE.md'], { ...h, stdin: 'one\n' })
    expect(wrote.code).toBe(0)
    const [, hash = ''] = /^wrote CLAUDE.md\t(\w{64})\n$/.exec(wrote.out) ?? []
    expect(hash).not.toBe('')
    expect((await kurumi(['instructions', 'list'], h)).out).toBe(`${hash}\t4\tCLAUDE.md\n`)
    const shown = await kurumi(['instructions', 'show', 'CLAUDE.md'], h)
    expect(shown).toMatchObject({ code: 0, out: 'one\n', err: `kurumi: hash ${hash}\n` })

    const conflict = `kurumi: CLAUDE.md is not as expected (it changed since you read it, it already exists, or it is gone); read it again\n`
    expect(
      await kurumi(['instructions', 'write', 'CLAUDE.md'], { ...h, stdin: 'two' }),
    ).toMatchObject({ code: 1, err: conflict })
    expect(
      await kurumi(['instructions', 'write', 'CLAUDE.md', '--expect', 'stale'], {
        ...h,
        stdin: 'two',
      }),
    ).toMatchObject({ code: 1, err: conflict })
    expect(
      await kurumi(['instructions', 'remove', 'CLAUDE.md', '--expect', 'stale'], h),
    ).toMatchObject({ code: 1, err: conflict })
    expect(await kurumi(['instructions', 'show', 'skills/none/SKILL.md'], h)).toMatchObject({
      code: 1,
      err: 'kurumi: no User Instructions file skills/none/SKILL.md\n',
    })
    expect((await kurumi(['instructions', 'write', '../outside'], { ...h, stdin: 'x' })).code).toBe(
      1,
    )

    expect(
      (await kurumi(['connection', 'add', 'anthropic'], { ...h, stdin: 'sk-ant-oat-x' })).code,
    ).toBe(0)
    const started = await kurumi(['run', 'start', '-c', 'anthropic', 'hi'], h)
    const [, runId = ''] = /run (\w+),/.exec(started.err) ?? []
    const run = JSON.parse((await kurumi(['run', 'show', runId], h)).out)
    expect(run.userInstructions).toEqual({
      _tag: 'reflected',
      changes: [{ path: 'CLAUDE.md', kind: 'modified', result: 'applied' }],
    })
    const after = await kurumi(['instructions', 'show', 'CLAUDE.md'], h)
    expect(after.out).toBe('agent\n')
    const [, current = ''] = /hash (\w+)/.exec(after.err) ?? []
    expect(
      (await kurumi(['instructions', 'remove', 'CLAUDE.md', '--expect', current], h)).out,
    ).toBe('removed CLAUDE.md\n')
    expect((await kurumi(['instructions', 'list'], h)).out).toBe('')
  } finally {
    await h.stop()
    docker.remove()
  }
})
