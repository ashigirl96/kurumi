import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { kurumiInstructionsDir } from '@kurumi/agent/image'
import { HostApi, SessionBusy } from '@kurumi/host-api'
import { Effect, flow } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

import { fakeDocker } from './testing.ts'

type Client = HttpApiClient.ForApi<typeof HostApi>

/** 同じ Kurumi Home で起こし直した Host では、Connection は残っていて、足し直しは断られるだけでよい */
const clientOf = async (h: { readonly url: string; readonly token: string }) => {
  const call = <A, E>(f: (c: Client) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      HttpApiClient.make(HostApi, {
        baseUrl: h.url,
        transformClient: HttpClient.mapRequest(flow(HttpClientRequest.bearerToken(h.token))),
      }).pipe(Effect.flatMap(f), Effect.result, Effect.provide(FetchHttpClient.layer)),
    )
  await call((c) =>
    c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }),
  )
  return {
    ok: async <A, E>(f: (c: Client) => Effect.Effect<A, E>) => {
      const r = await call(f)
      if (r._tag === 'Failure') throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`)
      return r.success
    },
    failure: async <A, E>(f: (c: Client) => Effect.Effect<A, E>) => {
      const r = await call(f)
      if (r._tag === 'Success') throw new Error('expected a failure')
      return r.failure
    },
  }
}

const until = async <A>(read: () => Promise<A> | A, done: (a: A) => boolean) => {
  for (let i = 0; i < 100; i++) {
    const a = await read()
    if (done(a)) return a
    await Bun.sleep(100)
  }
  throw new Error('timed out')
}

const start = (sessionId?: string) => (c: Client) =>
  c.runs.start({ payload: { prompt: 'hi', sessionId } })

const finishedOn =
  (ok: Awaited<ReturnType<typeof clientOf>>['ok']) => async (sessionId?: string) => {
    const run = await ok(start(sessionId))
    return until(
      () => ok((c) => c.runs.get({ params: { id: run.id } })),
      (r) => r.status._tag !== 'running',
    )
  }

const rewriteRunRecord = (
  home: string,
  run: { readonly id: string; readonly sessionId: string },
  change: object,
) => {
  const record = join(home, 'sessions', run.sessionId, 'runs', `${run.id}.json`)
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), ...change }))
}

/** Go のモジュールのキャッシュのように、Agent が書き込みを許さずに残すディレクトリ */
const readOnlyTree = (dir: string) => {
  const leaf = join(dir, 'go', 'pkg', 'mod', 'example.com', 'dep@v1.0.0')
  mkdirSync(leaf, { recursive: true })
  writeFileSync(join(leaf, 'go.mod'), 'module example.com/dep')
  chmodSync(leaf, 0o555)
}

const remove = (id: string) => (c: Client) => c.sessions.remove({ params: { id } })

const projectsOf = (home: string, sid: string) => join(home, 'sessions', sid, 'projects')

const finishedRun = (ok: Awaited<ReturnType<typeof clientOf>>['ok'], id: string) =>
  until(
    () => ok((c) => c.runs.get({ params: { id } })),
    (r) => r.status._tag !== 'running',
  )

test('Session を指定しない Run は新しい Session を作り、異なる Session の Run は同時に動き、同じ Session の次の Run は SessionBusy で断る', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const first = await ok(start())
    expect(first.sessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(readdirSync(join(h.home, 'sessions', first.sessionId, 'runs'))).toEqual([
      `${first.id}.json`,
    ])
    const running = {
      _tag: 'SessionBusy',
      id: first.sessionId,
      reason: { _tag: 'running', runId: first.id },
    }
    expect(await failure(start(first.sessionId))).toMatchObject(running)
    expect(await failure(remove(first.sessionId))).toMatchObject(running)

    const other = await ok(start())
    expect(other.sessionId).not.toBe(first.sessionId)
    await until(docker.claudeArgs, (lines) => lines.length === 2)
    expect((await ok((c) => c.runs.list())).map((r) => [r.id, r.sessionId, r.status._tag])).toEqual(
      [
        [other.id, other.sessionId, 'running'],
        [first.id, first.sessionId, 'running'],
      ],
    )
    for (const run of [first, other]) {
      const args = docker.claudeArgs().find((l) => l.includes(`--session-id=${run.sessionId}`))
      expect(args).toContain(`-v ${join(h.home, 'work')}:/work`)
      expect(args).toContain(`-v ${projectsOf(h.home, run.sessionId)}:/cfg/projects`)
    }

    expect(await ok((c) => c.sessions.list())).toEqual([
      { id: other.sessionId, createdAt: other.startedAt, runningRunId: other.id },
      { id: first.sessionId, createdAt: first.startedAt, runningRunId: first.id },
    ])
    const detail = await ok((c) => c.sessions.get({ params: { id: first.sessionId } }))
    expect(detail.session.runningRunId).toBe(first.id)
    expect(detail.runs.map((r) => r.id)).toEqual([first.id])
    expect(detail.staleSandbox).toBe(false)

    await ok((c) => c.runs.cancel({ params: { id: first.id } }))
    const next = await ok(start(first.sessionId))
    expect(next.sessionId).toBe(first.sessionId)
    expect(await ok((c) => c.status())).toMatchObject({ runningRuns: 2, leftoverSandboxes: 0 })
  } finally {
    await h.stop()
    docker.remove()
  }
})

const treeOf = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const path = join(e.parentPath, e.name)
        return [relative(dir, path), readFileSync(path, 'utf8')]
      }),
  )

const ruleOf = (home: string) =>
  readFileSync(join(home, 'etc', 'claude-code', '.claude', 'rules', 'kurumi-actions.md'), 'utf8')

const configOf = (home: string): { connections: { name: string; plugin: string }[] } =>
  JSON.parse(readFileSync(join(home, 'etc', 'codemode', 'config.json'), 'utf8'))

const noAction = '# Actions\n\nNo Action is available.\n'

test('Agent Sandbox は Kurumi Instructions と Codemode の設定を Kurumi Home から読み取り専用で重ね、/cfg に rules も settings.json も作らない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    await finishedOn((await clientOf(h)).ok)()
    const args = docker.claudeArgs()[0]!.split(' ')
    const mounts = args.filter((_, i) => args[i - 1] === '-v')
    expect(mounts).toContain(`${join(h.home, 'etc', 'claude-code')}:/etc/claude-code:ro`)
    expect(mounts).toContain(`${join(h.home, 'etc', 'codemode')}:/.codemode:ro`)
    expect(mounts.filter((m) => m.includes('kurumi-actions.md'))).toEqual([])
    expect(docker.cfgList()).toBe('projects')
    expect(
      await until(
        () => ruleOf(h.home),
        (r) => r === noAction,
      ),
    ).toBe(noAction)
    expect(configOf(h.home)).toEqual({ connections: [] })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Action の案内と Codemode の設定は、Connection の追加・無効化・有効化・削除と Host の起動で、Kurumi Home に 1 組だけ作り直す', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    await ok((c) => c.connections.add({ payload: { template: 'github', secret: 'github_pat_x' } }))
    expect(ruleOf(h.home)).toContain('- github.issue.get [read] Get an issue')
    expect(configOf(h.home).connections).toEqual([
      expect.objectContaining({ name: 'github', plugin: 'github' }),
    ])
    expect(readFileSync(join(h.home, 'etc', 'codemode', 'config.json'), 'utf8')).not.toContain(
      'github_pat_x',
    )

    await ok((c) =>
      c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: false } }),
    )
    expect(ruleOf(h.home)).toBe(noAction)
    expect(configOf(h.home)).toEqual({ connections: [] })

    // Host を止めている間に消えても、起動のときに DB の状態から作り直す
    await h.kill()
    rmSync(join(h.home, 'etc'), { recursive: true })
    const disabled = await docker.start(h.home)
    try {
      await until(
        () => existsSync(join(h.home, 'etc', 'codemode', 'config.json')),
        (exists) => exists,
      )
      expect(ruleOf(h.home)).toBe(noAction)
      expect(configOf(h.home)).toEqual({ connections: [] })
      const again = await clientOf(disabled)
      await again.ok((c) =>
        c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: true } }),
      )
      expect(ruleOf(h.home)).toContain('github.issue.get')
      await disabled.kill()
      rmSync(join(h.home, 'etc'), { recursive: true })
      const enabled = await docker.start(h.home)
      try {
        await until(
          () => ruleOf(h.home),
          (r) => r.includes('github.issue.get'),
        )
        expect(configOf(h.home).connections.map((c) => c.name)).toEqual(['github'])
        await (
          await clientOf(enabled)
        ).ok((c) => c.connections.remove({ params: { name: 'github' } }))
        expect(ruleOf(h.home)).toBe(noAction)
        expect(configOf(h.home)).toEqual({ connections: [] })
      } finally {
        await enabled.stop()
      }
    } finally {
      await disabled.kill()
    }
  } finally {
    rmSync(h.home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Credential Gateway は有効な Connection の Credential だけを持ち、無効にした Connection は、次の Run から付けない', async () => {
  const docker = fakeDocker()
  docker.probe()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    await ok((c) => c.connections.add({ payload: { template: 'github', secret: 'github_pat_x' } }))
    const connectionsSeen = async () =>
      (await finishedOn(ok)()).events.flatMap((e) => ('connection' in e ? [e.connection] : []))

    expect(await connectionsSeen()).toContain('github')
    await ok((c) =>
      c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: false } }),
    )
    expect(await connectionsSeen()).toEqual([])
    await ok((c) =>
      c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: true } }),
    )
    expect(await connectionsSeen()).toContain('github')
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('有効な Connection に api.anthropic.com:443 が無い Run は、始めずに断る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    await ok((c) =>
      c.connections.setEnabled({ params: { name: 'anthropic' }, payload: { enabled: false } }),
    )
    expect(await failure(start())).toMatchObject({
      _tag: 'RunRejected',
      message: 'enable a connection for api.anthropic.com:443 (e.g. anthropic)',
    })
    expect(await ok((c) => c.runs.list())).toEqual([])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Host を起こすと、Kurumi Home の etc/claude-code は正本と Action の案内になり、利用者が足したものは消える', async () => {
  const docker = fakeDocker()
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-host-')))
  mkdirSync(join(home, 'etc', 'claude-code', '.claude', 'rules'), { recursive: true })
  writeFileSync(join(home, 'etc', 'claude-code', 'CLAUDE.md'), 'edited by hand')
  writeFileSync(join(home, 'etc', 'claude-code', '.claude', 'rules', 'mine.md'), 'mine')
  const h = await docker.start(home)
  try {
    await until(
      () => ruleOf(home),
      (r) => r === noAction,
    )
    const installed = treeOf(join(home, 'etc', 'claude-code'))
    expect(installed).toEqual({
      ...treeOf(kurumiInstructionsDir),
      '.claude/rules/kurumi-actions.md': noAction,
    })
    expect(Object.keys(installed)).toContain('CLAUDE.md')
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Host が作る形でない Session の ID と、知らない欄を持つ Run の開始の要求を断り、パスに使わない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const made = await finishedOn(ok)()
    const outside = join(h.home, 'outside')
    mkdirSync(outside)
    for (const id of [
      made.sessionId.toUpperCase(),
      crypto.randomUUID(),
      '../outside',
      `${made.sessionId}/../../outside`,
    ]) {
      expect(await failure(start(id))).toMatchObject({ _tag: 'SessionNotFound', id })
      expect(await failure((c) => c.sessions.get({ params: { id } }))).toMatchObject({
        _tag: 'SessionNotFound',
      })
      expect(await failure(remove(id))).toMatchObject({ _tag: 'SessionNotFound' })
    }
    expect(readdirSync(outside)).toEqual([])

    const response = await fetch(`${h.url}/api/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: 'hi',
        connectionNames: ['anthropic'],
        unknown: 'x',
      }),
    })
    expect(response.status).toBe(400)
    expect(readdirSync(join(h.home, 'sessions'))).toEqual([made.sessionId])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Session の始め方は会話記録で決まり、リンクに替えられた会話記録は会話記録の消失として Run を失敗させる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const finished = finishedOn((await clientOf(h)).ok)
    const first = await finished()
    const sid = first.sessionId
    const projects = projectsOf(h.home, sid)
    expect(first.status._tag).toBe('failed')
    expect(docker.claudeArgs()[0]).toContain(`--session-id=${sid}`)
    expect(readdirSync(join(h.home, 'tmp', 'runs'))).toEqual([])

    // 最初の Run が会話記録を書く前に失敗したので、次の Run も新しい会話として始まる
    expect((await finished(sid)).sessionId).toBe(sid)
    expect(docker.claudeArgs()[1]).toContain(`--session-id=${sid}`)
    expect(docker.claudeArgs()[1]).not.toContain('--resume')

    // 返事の前に中断された Run の会話記録があれば、その続きから始まる
    mkdirSync(join(projects, '-work'))
    const transcript = join(projects, '-work', `${sid}.jsonl`)
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', uuid: crypto.randomUUID() })}\n`)
    await finished(sid)
    expect(docker.claudeArgs()[2]).toContain(`--resume=${sid}`)

    const elsewhere = join(docker.bin, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, `${sid}.jsonl`), readFileSync(transcript))
    rmSync(transcript)
    symlinkSync(join(elsewhere, `${sid}.jsonl`), transcript)
    expect((await finished(sid)).status).toMatchObject({
      _tag: 'failed',
      reason: expect.stringContaining('transcript is lost'),
    })

    rmSync(join(projects, '-work'), { recursive: true })
    symlinkSync(elsewhere, join(projects, '-work'))
    expect((await finished(sid)).status).toMatchObject({
      _tag: 'failed',
      reason: expect.stringContaining('transcript is lost'),
    })
    expect(docker.claudeArgs()).toHaveLength(3)
    expect(readdirSync(elsewhere)).toEqual([`${sid}.jsonl`])

    // 会話記録の消失から抜けるには、新しい Session で始める
    const fresh = await finished()
    expect(fresh.sessionId).not.toBe(sid)
    expect(docker.claudeArgs()[3]).toContain(`--session-id=${fresh.sessionId}`)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('改行の無い長すぎる行を含む会話記録は、メモリに載せきらずに会話記録の消失として Run を失敗させる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  try {
    const first = await (await clientOf(h)).ok(start())
    const sid = first.sessionId
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    await h.kill()
    const uuid = crypto.randomUUID()
    rewriteRunRecord(home, first, { uuid })
    const transcript = join(projectsOf(home, sid), '-work')
    mkdirSync(transcript, { recursive: true })
    writeFileSync(
      join(transcript, `${sid}.jsonl`),
      `${'x'.repeat(64 * 1024 * 1024)}\n${JSON.stringify({ type: 'assistant', uuid })}\n`,
    )

    const again = await docker.start(home)
    try {
      expect((await finishedOn((await clientOf(again)).ok)(sid)).status).toMatchObject({
        _tag: 'failed',
        reason: expect.stringContaining('transcript is lost'),
      })
      expect(docker.claudeArgs()).toHaveLength(1)
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('時計が戻った後に始めた Run の会話記録が消えると、Host を起こし直しても会話記録の消失として Run を失敗させる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  try {
    const finished = finishedOn((await clientOf(h)).ok)
    const first = await finished()
    const sid = first.sessionId
    const second = await finished(sid)
    await h.kill()

    const firstUuid = crypto.randomUUID()
    rewriteRunRecord(home, first, { uuid: firstUuid })
    rewriteRunRecord(home, second, {
      uuid: crypto.randomUUID(),
      startedAt: first.startedAt - 60_000,
    })
    const transcript = join(projectsOf(home, sid), '-work')
    mkdirSync(transcript, { recursive: true })
    writeFileSync(
      join(transcript, `${sid}.jsonl`),
      `${JSON.stringify({ type: 'assistant', uuid: firstUuid })}\n`,
    )

    const again = await docker.start(home)
    try {
      expect((await finishedOn((await clientOf(again)).ok)(sid)).status).toMatchObject({
        _tag: 'failed',
        reason: expect.stringContaining('transcript is lost'),
      })
      expect(docker.claudeArgs()).toHaveLength(2)
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Host を Run の途中で kill -9 で止めて起こし直すと、Session と記録と作業ファイルは残り、その Run は Tool Call も出来事も無い interrupted（host）になる', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  const home = h.home
  try {
    const run = await (await clientOf(h)).ok(start())
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    writeFileSync(join(home, 'work', 'draft.txt'), 'draft')
    // Session を作る途中で落ちた Host が残すもの
    mkdirSync(join(home, 'tmp', `session-${crypto.randomUUID()}`, 'projects'), {
      recursive: true,
    })
    readOnlyTree(join(home, 'tmp', 'runs', run.id, 'home'))
    await h.kill()

    const again = await docker.start(home)
    try {
      const { ok } = await clientOf(again)
      expect(await ok((c) => c.runs.get({ params: { id: run.id } }))).toMatchObject({
        status: { _tag: 'interrupted', by: 'host' },
        events: [],
        toolCalls: [],
      })
      expect(await ok((c) => c.sessions.list())).toEqual([
        { id: run.sessionId, createdAt: run.startedAt },
      ])
      expect(readdirSync(join(home, 'tmp'))).toEqual([])
      expect(readdirSync(join(home, 'sessions'))).toEqual([run.sessionId])
      expect(readFileSync(join(home, 'work', 'draft.txt'), 'utf8')).toBe('draft')
      expect(await ok(start(run.sessionId))).toMatchObject({ sessionId: run.sessionId })
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('動いている Run を止めると、片付けを終えてから interrupted（user）の Run を返し、同じ Session の次の Run を始められる', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const run = await ok(start())
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    readOnlyTree(join(h.home, 'tmp', 'runs', run.id, 'home'))

    const cancelled = await ok((c) => c.runs.cancel({ params: { id: run.id } }))
    expect(cancelled).toMatchObject({
      id: run.id,
      status: { _tag: 'interrupted', by: 'user' },
      finishedAt: expect.any(Number),
    })
    expect(readdirSync(join(h.home, 'tmp', 'runs'))).toEqual([])
    expect(await ok((c) => c.runs.cancel({ params: { id: run.id } }))).toEqual(cancelled)
    expect(await ok((c) => c.runs.get({ params: { id: run.id } }))).toEqual(cancelled)

    expect(await ok(start(run.sessionId))).toMatchObject({ sessionId: run.sessionId })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('終わった Run を止める要求は何も変えずに今の Run を返し、存在しない Run を止める要求は RunNotFound で断る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const run = await ok(start())
    const failed = await finishedRun(ok, run.id)
    expect(failed.status._tag).toBe('failed')
    expect(await ok((c) => c.runs.cancel({ params: { id: run.id } }))).toEqual(failed)
    expect(await failure((c) => c.runs.cancel({ params: { id: '000000000000' } }))).toMatchObject({
      _tag: 'RunNotFound',
      id: '000000000000',
    })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('古い Agent Sandbox が消えたと Docker で確かめられるまで、その Session の Run の開始と削除を断り、別の Session の Run は始め、Host の状態に残った数を出す', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  try {
    const { ok, failure } = await clientOf(h)
    const first = await finishedOn(ok)()
    const sid = first.sessionId
    const other = await finishedOn(ok)()
    docker.leftover(sid)
    const refused = { _tag: 'SessionBusy', id: sid, reason: { _tag: 'staleSandbox' } }
    expect(await failure(start(sid))).toMatchObject(refused)
    expect(await failure(remove(sid))).toMatchObject(refused)
    expect(await ok((c) => c.sessions.get({ params: { id: sid } }))).toMatchObject({
      staleSandbox: true,
    })
    expect(await ok((c) => c.sessions.get({ params: { id: other.sessionId } }))).toMatchObject({
      staleSandbox: false,
    })
    await finishedRun(ok, (await ok(start(other.sessionId))).id)
    await finishedRun(ok, (await ok(start())).id)
    expect(await ok((c) => c.status())).toMatchObject({ leftoverSandboxes: 1 })
    await h.kill()

    // 起動のときの片付けでも消せないが、起動は続く
    const again = await docker.start(home)
    try {
      const after = await clientOf(again)
      expect(await after.failure(start(sid))).toMatchObject(refused)
      expect(await after.failure(remove(sid))).toMatchObject(refused)
      expect(await after.ok((c) => c.status())).toMatchObject({ leftoverSandboxes: 1 })
      docker.failPs()
      expect(await after.failure(start(sid))).toMatchObject(refused)
      expect(await after.failure(remove(sid))).toMatchObject(refused)
      expect(await after.ok((c) => c.sessions.get({ params: { id: sid } }))).toMatchObject({
        staleSandbox: true,
      })
      expect(await after.ok((c) => c.status())).toMatchObject({ leftoverSandboxes: 'unknown' })
      docker.failPs(false)
      docker.allowRemove()
      const next = await after.ok(start(sid))
      expect(next).toMatchObject({ sessionId: sid })
      await finishedRun(after.ok, next.id)
      expect(await after.ok((c) => c.status())).toMatchObject({ leftoverSandboxes: 0 })
      await after.ok(remove(sid))
      expect((await after.ok((c) => c.sessions.list())).map((x) => x.id)).not.toContain(sid)
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Kurumi Home を別の綴りで指して起こし直しても、古い Agent Sandbox が消えるまで、その Session の Run の開始と削除を断る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  const link = `${home}-link`
  symlinkSync(home, link)
  try {
    const { ok } = await clientOf(h)
    const sid = (await finishedOn(ok)()).sessionId
    docker.leftover(sid)
    await h.kill()

    const refused = { _tag: 'SessionBusy', id: sid, reason: { _tag: 'staleSandbox' } }
    for (const spelling of [`${home}/`, `${home}/./sessions/..`, link]) {
      const again = await docker.start(spelling)
      try {
        const after = await clientOf(again)
        expect(await after.ok((c) => c.sessions.get({ params: { id: sid } }))).toMatchObject({
          staleSandbox: true,
        })
        expect(await after.failure(start(sid))).toMatchObject(refused)
        expect(await after.failure(remove(sid))).toMatchObject(refused)
      } finally {
        await again.kill()
      }
    }
  } finally {
    rmSync(link, { force: true })
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Session を消すと、会話記録と Run の記録が消え、作業ファイルと Agent が置いたリンクの先は残り、別の Session の Run は動き続ける', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const run = await finishedOn(ok)()
    const sid = run.sessionId
    docker.hang()
    const other = await ok(start())
    const outside = join(docker.bin, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'host')
    chmodSync(outside, 0o500)
    const projects = projectsOf(h.home, sid)
    writeFileSync(join(h.home, 'work', 'kept.txt'), 'kept')
    symlinkSync(outside, join(projects, '-work'))
    symlinkSync(join(outside, 'keep.txt'), join(projects, 'file-link'))
    readOnlyTree(projects)

    await ok(remove(sid))
    expect((await ok((c) => c.sessions.list())).map((x) => x.id)).toEqual([other.sessionId])
    expect(await failure((c) => c.sessions.get({ params: { id: sid } }))).toMatchObject({
      _tag: 'SessionNotFound',
    })
    expect(await failure(start(sid))).toMatchObject({ _tag: 'SessionNotFound', id: sid })
    expect(await failure((c) => c.runs.get({ params: { id: run.id } }))).toMatchObject({
      _tag: 'RunNotFound',
    })
    expect(readdirSync(join(h.home, 'sessions'))).toEqual([other.sessionId])
    expect(readdirSync(join(h.home, 'tmp')).filter((n) => n.includes(sid))).toEqual([])
    expect(readFileSync(join(h.home, 'work', 'kept.txt'), 'utf8')).toBe('kept')
    expect(readdirSync(outside)).toEqual(['keep.txt'])
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('host')
    expect(statSync(outside).mode & 0o777).toBe(0o500)
    chmodSync(outside, 0o700)
    expect(await ok((c) => c.runs.get({ params: { id: other.id } }))).toMatchObject({
      status: { _tag: 'running' },
    })
    expect(await failure(remove(sid))).toMatchObject({ _tag: 'SessionNotFound', id: sid })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('古い Agent Sandbox を確かめている間に Host が落ちると、起こし直した後も Session は全部残っていて、消し直せる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  try {
    const { ok } = await clientOf(h)
    const run = await finishedOn(ok)()
    const sid = run.sessionId
    docker.holdPs()
    const removing = ok(remove(sid)).catch(() => undefined)
    await until(docker.psHeld, Boolean)
    await h.kill()
    await removing
    docker.holdPs(false)

    const again = await docker.start(home)
    try {
      const after = await clientOf(again)
      const detail = await after.ok((c) => c.sessions.get({ params: { id: sid } }))
      expect(detail.runs.map((r) => r.id)).toEqual([run.id])
      await after.ok(remove(sid))
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Session を消している間に来た Run の開始は削除中という理由で断り、別の Session の Run は始める', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const sid = (await finishedOn(ok)()).sessionId
    docker.holdPs()
    const removing = ok(remove(sid))
    await until(docker.psHeld, Boolean)
    const refused = await failure(start(sid))
    expect(refused).toMatchObject({ _tag: 'SessionBusy', id: sid, reason: { _tag: 'removing' } })
    // Web は、Host API のクライアントが返す SessionBusy から文を作る
    expect(refused).toBeInstanceOf(SessionBusy)
    expect((await ok(start())).sessionId).not.toBe(sid)
    docker.holdPs(false)
    await removing
    expect(await failure(start(sid))).toMatchObject({ _tag: 'SessionNotFound', id: sid })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Run を始める前に古い Agent Sandbox を確かめている間も、API が見せる Run の ID はどれも引け、断った開始は Run を作らない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const first = await finishedOn(ok)()
    const sid = first.sessionId
    docker.leftover(sid)
    expect(await failure(start(sid))).toMatchObject({ _tag: 'SessionBusy', id: sid })
    expect((await ok((c) => c.runs.list())).map((r) => r.id)).toEqual([first.id])

    docker.allowRemove()
    docker.holdPs()
    const starting = ok(start(sid))
    await until(docker.psHeld, Boolean)
    const busy = await failure(start(sid))
    expect(busy).toMatchObject({ _tag: 'SessionBusy', id: sid })
    const shown = [
      ...('reason' in busy && busy.reason._tag === 'running' ? [busy.reason.runId] : []),
      ...(await ok((c) => c.sessions.list())).flatMap((x) => x.runningRunId ?? []),
    ]
    for (const id of shown) await ok((c) => c.runs.get({ params: { id } }))
    docker.holdPs(false)
    const next = await starting
    expect(await ok((c) => c.runs.get({ params: { id: next.id } }))).toMatchObject({
      sessionId: sid,
    })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('途中で切られた要求と、ファイルの操作で失敗した削除は、Session を塞いだままにしない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const sid = (await finishedOn(ok)()).sessionId

    docker.holdPs()
    const aborted = new AbortController()
    const request = fetch(`${h.url}/api/sessions/${sid}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${h.token}` },
      signal: aborted.signal,
    }).catch(() => undefined)
    await until(docker.psHeld, Boolean)
    aborted.abort()
    await request
    docker.holdPs(false)
    await finishedRun(ok, (await ok(start(sid))).id)

    // root でも書けないよう、Host が消す Session を移す `tmp/` をファイルに替える
    const tmp = join(h.home, 'tmp')
    rmSync(tmp, { recursive: true, force: true })
    writeFileSync(tmp, '')
    expect(await failure(remove(sid))).not.toMatchObject({ _tag: 'SessionBusy' })
    rmSync(tmp)
    expect(await ok(start(sid))).toMatchObject({ sessionId: sid })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('denied-hosts に名前でない行があると、行番号付きの理由で Run の開始を断り、直せば次の Run から通る', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const path = join(h.home, 'denied-hosts')
    writeFileSync(path, '# 拒否する名前\n\nexample.test\nnot a host\n')
    const rejected = await failure(start())
    expect(rejected).toMatchObject({ _tag: 'RunRejected' })
    expect(JSON.stringify(rejected)).toContain(`${path}:4`)
    writeFileSync(path, 'Example.TEST.\n[::1]\n')
    await ok(start())
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('denied-hosts が無くても Run は始まる', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    expect((await ok(start())).id).toBeString()
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Denied Host の API は、ほかの行を残したまま追加・置き換え・削除でき、同じ名前の追加は何もしない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const path = join(h.home, 'denied-hosts')
    expect(await ok((c) => c.deniedHosts.list())).toEqual([])

    expect(await ok((c) => c.deniedHosts.add({ payload: { host: 'A.Example.test.' } }))).toEqual([
      'a.example.test',
    ])
    writeFileSync(path, `# 手で書いた\n\n${readFileSync(path, 'utf8')}[::1]\n`)
    expect(await ok((c) => c.deniedHosts.add({ payload: { host: 'a.example.test' } }))).toEqual([
      'a.example.test',
      '::1',
    ])
    expect(readFileSync(path, 'utf8')).toBe('# 手で書いた\n\na.example.test\n[::1]\n')

    expect(
      await ok((c) =>
        c.deniedHosts.replace({
          params: { host: 'A.EXAMPLE.test' },
          payload: { host: 'b.example.test' },
        }),
      ),
    ).toEqual(['b.example.test', '::1'])
    expect(readFileSync(path, 'utf8')).toBe('# 手で書いた\n\nb.example.test\n[::1]\n')

    expect(
      await ok((c) =>
        c.deniedHosts.replace({ params: { host: '::1' }, payload: { host: 'B.example.test' } }),
      ),
    ).toEqual(['b.example.test'])
    expect(readFileSync(path, 'utf8')).toBe('# 手で書いた\n\nb.example.test\n')
    writeFileSync(path, `${readFileSync(path, 'utf8')}[::1]\n`)

    expect(await ok((c) => c.deniedHosts.remove({ params: { host: 'nothing.test' } }))).toEqual([
      'b.example.test',
      '::1',
    ])
    expect(await ok((c) => c.deniedHosts.remove({ params: { host: '::1' } }))).toEqual([
      'b.example.test',
    ])
    expect(readFileSync(path, 'utf8')).toBe('# 手で書いた\n\nb.example.test\n')
    expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Denied Host の API は、名前でない入力と、ファイルの名前でない行を、400 の DeniedHostRejected で断る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const path = join(h.home, 'denied-hosts')
    expect(
      await failure((c) => c.deniedHosts.add({ payload: { host: 'not a host' } })),
    ).toMatchObject({ _tag: 'DeniedHostRejected' })
    expect(
      await failure((c) =>
        c.deniedHosts.replace({ params: { host: 'x.test' }, payload: { host: 'y.test' } }),
      ),
    ).toMatchObject({ _tag: 'DeniedHostRejected' })

    writeFileSync(path, 'ok.test\nbad line\n')
    for (const call of [
      (c: Client) => c.deniedHosts.list(),
      (c: Client) => c.deniedHosts.add({ payload: { host: 'x.test' } }),
      (c: Client) => c.deniedHosts.remove({ params: { host: 'ok.test' } }),
    ])
      expect(JSON.stringify(await failure(call))).toContain(`${path}:2`)
    expect(readFileSync(path, 'utf8')).toBe('ok.test\nbad line\n')

    writeFileSync(path, 'ok.test\n')
    expect(await ok((c) => c.deniedHosts.list())).toEqual(['ok.test'])
  } finally {
    await h.stop()
    docker.remove()
  }
})
