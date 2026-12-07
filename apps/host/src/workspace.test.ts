import { expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { HostApi, WorkspaceBusy } from '@kurumi/host-api'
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

const start = (workspaceId?: string) => (c: Client) =>
  c.runs.start({ payload: { prompt: 'hi', connectionNames: ['anthropic'], workspaceId } })

const finishedOn =
  (ok: Awaited<ReturnType<typeof clientOf>>['ok']) => async (workspaceId?: string) => {
    const run = await ok(start(workspaceId))
    return until(
      () => ok((c) => c.runs.get({ params: { id: run.id } })),
      (r) => r.status._tag !== 'running',
    )
  }

const rewriteRunRecord = (
  home: string,
  run: { readonly id: string; readonly workspaceId: string },
  change: object,
) => {
  const record = join(home, 'workspaces', run.workspaceId, 'runs', `${run.id}.json`)
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), ...change }))
}

/** Go のモジュールのキャッシュのように、Agent が書き込みを許さずに残すディレクトリ */
const readOnlyTree = (dir: string) => {
  const leaf = join(dir, 'go', 'pkg', 'mod', 'example.com', 'dep@v1.0.0')
  mkdirSync(leaf, { recursive: true })
  writeFileSync(join(leaf, 'go.mod'), 'module example.com/dep')
  chmodSync(leaf, 0o555)
}

const reset = (id: string) => (c: Client) => c.workspaces.reset({ params: { id } })

test('Workspace を指定しない Run は新しい Workspace を作り、そこで Run が動いている間は、次の Run を WorkspaceBusy で断る', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const first = await ok(start())
    expect(first.workspaceId).toMatch(/^[0-9a-f]{12}$/)
    expect(first.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    const running = {
      _tag: 'WorkspaceBusy',
      id: first.workspaceId,
      reason: { _tag: 'running', runId: first.id },
    }
    expect(await failure(start(first.workspaceId))).toMatchObject(running)
    expect(
      await failure((c) => c.workspaces.remove({ params: { id: first.workspaceId } })),
    ).toMatchObject(running)
    const other = await ok(start())
    expect(other.workspaceId).not.toBe(first.workspaceId)

    expect(await ok((c) => c.workspaces.list())).toContainEqual({
      id: first.workspaceId,
      createdAt: expect.any(Number),
      sessionId: first.sessionId,
      files: join(h.home, 'workspaces', first.workspaceId, 'files'),
      runningRunId: first.id,
    })
    const detail = await ok((c) => c.workspaces.get({ params: { id: first.workspaceId } }))
    expect(detail.workspace.sessionId).toBe(first.sessionId)
    expect(detail.runs.map((r) => [r.id, r.sessionId])).toEqual([[first.id, first.sessionId]])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('存在しない Workspace と、Host が作る ID の形でない Workspace は WorkspaceNotFound で断り、パスに使わない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const made = await ok(start())
    const outside = join(h.home, 'outside')
    mkdirSync(outside)
    writeFileSync(
      join(outside, 'workspace.json'),
      readFileSync(join(h.home, 'workspaces', made.workspaceId, 'workspace.json')),
    )
    for (const id of ['000000000000', '../outside', `${made.workspaceId}/../../outside`]) {
      expect(await failure(start(id))).toMatchObject({ _tag: 'WorkspaceNotFound', id })
      expect(await failure((c) => c.workspaces.get({ params: { id } }))).toMatchObject({
        _tag: 'WorkspaceNotFound',
      })
    }
    expect(readdirSync(outside)).toEqual(['workspace.json'])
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
    const { workspaceId: ws, sessionId: sid } = first
    const projects = join(h.home, 'workspaces', ws, 'sessions', sid, 'projects')
    expect(first.status._tag).toBe('failed')
    expect(docker.claudeArgs()[0]).toContain(`--session-id=${sid}`)
    expect(docker.claudeArgs()[0]).toContain(`-v ${projects}:/cfg/projects`)
    expect(docker.claudeArgs()[0]).toContain(`-v ${join(h.home, 'workspaces', ws, 'files')}:/work`)
    const settings = JSON.parse(readFileSync(join(docker.bin, 'settings.json'), 'utf8'))
    expect(settings.cleanupPeriodDays).toBeGreaterThanOrEqual(36500)
    expect(readdirSync(join(h.home, 'tmp', 'runs'))).toEqual([])

    // 最初の Run が会話記録を書く前に失敗したので、次の Run も新しい会話として始まる
    expect((await finished(ws)).sessionId).toBe(sid)
    expect(docker.claudeArgs()[1]).toContain(`--session-id=${sid}`)
    expect(docker.claudeArgs()[1]).not.toContain('--resume')

    // 返事の前に中断された Run の会話記録があれば、その続きから始まる
    mkdirSync(join(projects, '-work'))
    const transcript = join(projects, '-work', `${sid}.jsonl`)
    writeFileSync(transcript, `${JSON.stringify({ type: 'user', uuid: crypto.randomUUID() })}\n`)
    await finished(ws)
    expect(docker.claudeArgs()[2]).toContain(`--resume=${sid}`)

    const elsewhere = join(docker.bin, 'elsewhere')
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, `${sid}.jsonl`), readFileSync(transcript))
    rmSync(transcript)
    symlinkSync(join(elsewhere, `${sid}.jsonl`), transcript)
    expect((await finished(ws)).status).toMatchObject({
      _tag: 'failed',
      reason: expect.stringContaining('transcript is lost'),
    })

    rmSync(join(projects, '-work'), { recursive: true })
    symlinkSync(elsewhere, join(projects, '-work'))
    expect((await finished(ws)).status).toMatchObject({
      _tag: 'failed',
      reason: expect.stringContaining('transcript is lost'),
    })
    expect(docker.claudeArgs()).toHaveLength(3)
    expect(readdirSync(elsewhere)).toEqual([`${sid}.jsonl`])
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
    const { workspaceId: ws, sessionId: sid } = first
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    await h.kill()
    const uuid = crypto.randomUUID()
    rewriteRunRecord(home, first, { uuid })
    const transcript = join(home, 'workspaces', ws, 'sessions', sid, 'projects', '-work')
    mkdirSync(transcript, { recursive: true })
    writeFileSync(
      join(transcript, `${sid}.jsonl`),
      `${'x'.repeat(64 * 1024 * 1024)}\n${JSON.stringify({ type: 'assistant', uuid })}\n`,
    )

    const again = await docker.start(home)
    try {
      expect((await finishedOn((await clientOf(again)).ok)(ws)).status).toMatchObject({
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
    const { workspaceId: ws, sessionId: sid } = first
    const second = await finished(ws)
    await h.kill()

    const firstUuid = crypto.randomUUID()
    rewriteRunRecord(home, first, { uuid: firstUuid })
    rewriteRunRecord(home, second, {
      uuid: crypto.randomUUID(),
      startedAt: first.startedAt - 60_000,
    })
    const transcript = join(home, 'workspaces', ws, 'sessions', sid, 'projects', '-work')
    mkdirSync(transcript, { recursive: true })
    writeFileSync(
      join(transcript, `${sid}.jsonl`),
      `${JSON.stringify({ type: 'assistant', uuid: firstUuid })}\n`,
    )

    const again = await docker.start(home)
    try {
      expect((await finishedOn((await clientOf(again)).ok)(ws)).status).toMatchObject({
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

test('Host を Run の途中で kill -9 で止めて起こし直すと、記録は残り、その Run は Tool Call も出来事も無い interrupted（host）になる', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  const home = h.home
  try {
    const run = await (await clientOf(h)).ok(start())
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    const ws = join(home, 'workspaces', run.workspaceId)
    const legacy = join(home, 'runs', 'legacy', 'work')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'keep.txt'), 'v2')
    mkdirSync(join(ws, 'sessions', crypto.randomUUID(), 'projects'), { recursive: true })
    // Workspace を作る途中で落ちた Host が残すもの
    mkdirSync(join(home, 'tmp', 'half-made', 'files'), { recursive: true })
    writeFileSync(join(home, 'tmp', 'half-made', 'workspace.json'), '{}')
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
      expect((await ok((c) => c.workspaces.list())).map((w) => [w.id, w.runningRunId])).toEqual([
        [run.workspaceId, undefined],
      ])
      const detail = await ok((c) => c.workspaces.get({ params: { id: run.workspaceId } }))
      expect(detail.runs.map((r) => r.id)).toEqual([run.id])
      expect(readdirSync(join(home, 'tmp'))).toEqual([])
      expect(readdirSync(join(ws, 'sessions'))).toEqual([run.sessionId])
      expect(readFileSync(join(legacy, 'keep.txt'), 'utf8')).toBe('v2')
      expect(await ok(start(run.workspaceId))).toMatchObject({ sessionId: run.sessionId })
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('動いている Run を止めると、片付けを終えてから interrupted（user）の Run を返し、同じ Workspace の次の Run を始められる', async () => {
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

    expect(await ok(start(run.workspaceId))).toMatchObject({ sessionId: run.sessionId })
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
    const failed = await until(
      () => ok((c) => c.runs.get({ params: { id: run.id } })),
      (r) => r.status._tag !== 'running',
    )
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

test('古い Agent Sandbox が消えたと Docker で確かめられるまで、その Workspace の Run を断り、Host を起こし直しても断る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  try {
    const { ok, failure } = await clientOf(h)
    const first = await ok(start())
    const ws = first.workspaceId
    await until(
      () => ok((c) => c.runs.get({ params: { id: first.id } })),
      (r) => r.status._tag !== 'running',
    )
    docker.leftover(ws)
    const refused = { _tag: 'WorkspaceBusy', id: ws, reason: { _tag: 'staleSandbox' } }
    expect(await failure(start(ws))).toMatchObject(refused)
    expect(await ok((c) => c.workspaces.get({ params: { id: ws } }))).toMatchObject({
      staleSandbox: true,
    })
    await h.kill()

    // 起動のときの片付けでも消せないが、起動は続く
    const again = await docker.start(home)
    try {
      const after = await clientOf(again)
      expect(await after.failure(start(ws))).toMatchObject(refused)
      expect(await after.failure((c) => c.workspaces.remove({ params: { id: ws } }))).toMatchObject(
        refused,
      )
      docker.failPs()
      expect(await after.failure(start(ws))).toMatchObject(refused)
      expect(await after.failure((c) => c.workspaces.remove({ params: { id: ws } }))).toMatchObject(
        refused,
      )
      expect(await after.ok((c) => c.workspaces.get({ params: { id: ws } }))).toMatchObject({
        staleSandbox: true,
      })
      docker.failPs(false)
      docker.allowRemove()
      const next = await after.ok(start(ws))
      expect(next).toMatchObject({ workspaceId: ws })
      await until(
        () => after.ok((c) => c.runs.get({ params: { id: next.id } })),
        (r) => r.status._tag !== 'running',
      )
      await after.ok((c) => c.workspaces.remove({ params: { id: ws } }))
      expect((await after.ok((c) => c.workspaces.list())).map((w) => w.id)).not.toContain(ws)
      const other = await after.ok(start())
      expect(
        await after.ok((c) => c.workspaces.get({ params: { id: other.workspaceId } })),
      ).toMatchObject({ staleSandbox: false })
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Kurumi Home を別の綴りで指して起こし直しても、古い Agent Sandbox が消えるまで、その Workspace の Run の開始と削除を断る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  const link = `${home}-link`
  symlinkSync(home, link)
  try {
    const { ok } = await clientOf(h)
    const first = await ok(start())
    const ws = first.workspaceId
    await until(
      () => ok((c) => c.runs.get({ params: { id: first.id } })),
      (r) => r.status._tag !== 'running',
    )
    docker.leftover(ws)
    await h.kill()

    const refused = { _tag: 'WorkspaceBusy', id: ws, reason: { _tag: 'staleSandbox' } }
    for (const spelling of [`${home}/`, `${home}/./workspaces/..`, link]) {
      const again = await docker.start(spelling)
      try {
        const after = await clientOf(again)
        expect(await after.ok((c) => c.workspaces.get({ params: { id: ws } }))).toMatchObject({
          staleSandbox: true,
        })
        expect(await after.failure(start(ws))).toMatchObject(refused)
        expect(
          await after.failure((c) => c.workspaces.remove({ params: { id: ws } })),
        ).toMatchObject(refused)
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

test('リセットは新しい Session の Workspace を返し、作業ファイルと Run の記録を残し、古い Session のディレクトリをリンクの先を辿らずに消す', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  const home = h.home
  try {
    const before = await clientOf(h)
    const run = await before.ok(start())
    const ws = run.workspaceId
    expect(await before.failure(reset(ws))).toMatchObject({
      _tag: 'WorkspaceBusy',
      id: ws,
      reason: { _tag: 'running', runId: run.id },
    })
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    await h.kill()

    const again = await docker.start(home)
    try {
      const { ok, failure } = await clientOf(again)
      const dir = join(home, 'workspaces', ws)
      writeFileSync(join(dir, 'files', 'kept.txt'), 'kept')
      // Agent が古い Session の会話記録の置き場に置いた、Host のファイルへのリンク
      const hostOwned = join(home, 'host-owned')
      mkdirSync(hostOwned)
      writeFileSync(join(hostOwned, 'secret.txt'), 'keep me')
      const projects = join(dir, 'sessions', run.sessionId, 'projects')
      mkdirSync(projects, { recursive: true })
      symlinkSync(hostOwned, join(projects, '-work'))
      symlinkSync(join(hostOwned, 'secret.txt'), join(projects, 'secret.jsonl'))

      docker.leftover(ws)
      expect(await failure(reset(ws))).toMatchObject({
        _tag: 'WorkspaceBusy',
        id: ws,
        reason: { _tag: 'staleSandbox' },
      })
      docker.allowRemove()

      docker.holdPs()
      const resetting = ok(reset(ws))
      await until(docker.psHeld, Boolean)
      expect(await failure(start(ws))).toMatchObject({
        _tag: 'WorkspaceBusy',
        id: ws,
        reason: { _tag: 'resetting' },
      })
      docker.holdPs(false)
      const after = await resetting

      expect(after).toMatchObject({ id: ws, files: join(dir, 'files') })
      expect(after.sessionId).toMatch(/^[0-9a-f-]{36}$/)
      expect(after.sessionId).not.toBe(run.sessionId)
      expect(readFileSync(join(dir, 'files', 'kept.txt'), 'utf8')).toBe('kept')
      expect(readdirSync(join(dir, 'sessions'))).toEqual([])
      expect(readdirSync(hostOwned)).toEqual(['secret.txt'])
      expect(readFileSync(join(hostOwned, 'secret.txt'), 'utf8')).toBe('keep me')

      const detail = await ok((c) => c.workspaces.get({ params: { id: ws } }))
      expect(detail.workspace.sessionId).toBe(after.sessionId)
      expect(detail.runs.map((r) => [r.id, r.sessionId])).toEqual([[run.id, run.sessionId]])
      expect(await ok(start(ws))).toMatchObject({ sessionId: after.sessionId })
      await until(docker.claudeArgs, (lines) => lines.length === 2)
      expect(docker.claudeArgs()[1]).toContain(`--session-id=${after.sessionId}`)
      expect(await failure(reset('../outside'))).toMatchObject({ _tag: 'WorkspaceNotFound' })
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Workspace を消すと、作業ファイル・会話記録・Run の記録が一緒に消え、Agent が置いたリンクの先は消さない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const run = await ok(start())
    const ws = run.workspaceId
    await until(
      () => ok((c) => c.runs.get({ params: { id: run.id } })),
      (r) => r.status._tag !== 'running',
    )
    const dir = join(h.home, 'workspaces', ws)
    const outside = join(docker.bin, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'host')
    chmodSync(outside, 0o500)
    const projects = join(dir, 'sessions', run.sessionId, 'projects')
    mkdirSync(projects, { recursive: true })
    symlinkSync(outside, join(dir, 'files', 'dir-link'))
    symlinkSync(join(outside, 'keep.txt'), join(dir, 'files', 'file-link'))
    symlinkSync(outside, join(projects, '-work'))
    readOnlyTree(projects)

    await ok((c) => c.workspaces.remove({ params: { id: ws } }))
    expect((await ok((c) => c.workspaces.list())).map((w) => w.id)).not.toContain(ws)
    expect(await failure((c) => c.workspaces.get({ params: { id: ws } }))).toMatchObject({
      _tag: 'WorkspaceNotFound',
    })
    expect(await failure(start(ws))).toMatchObject({ _tag: 'WorkspaceNotFound', id: ws })
    expect(await failure((c) => c.runs.get({ params: { id: run.id } }))).toMatchObject({
      _tag: 'RunNotFound',
    })
    expect((await ok((c) => c.runs.list())).map((r) => r.id)).not.toContain(run.id)
    expect(readdirSync(join(h.home, 'workspaces'))).not.toContain(ws)
    expect(readdirSync(join(h.home, 'tmp')).filter((n) => n.includes(ws))).toEqual([])
    expect(readdirSync(outside)).toEqual(['keep.txt'])
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('host')
    expect(statSync(outside).mode & 0o777).toBe(0o500)
    chmodSync(outside, 0o700)

    for (const id of [ws, '../workspaces'])
      expect(await failure((c) => c.workspaces.remove({ params: { id } }))).toMatchObject({
        _tag: 'WorkspaceNotFound',
        id,
      })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('古い Agent Sandbox を確かめている間に Host が落ちると、起こし直した後も Workspace は全部残っていて、消し直せる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  try {
    const { ok } = await clientOf(h)
    const run = await ok(start())
    const ws = run.workspaceId
    await until(
      () => ok((c) => c.runs.get({ params: { id: run.id } })),
      (r) => r.status._tag !== 'running',
    )
    writeFileSync(join(home, 'workspaces', ws, 'files', 'work.txt'), 'draft')
    docker.holdPs()
    const removing = ok((c) => c.workspaces.remove({ params: { id: ws } })).catch(() => undefined)
    await until(docker.psHeld, Boolean)
    await h.kill()
    await removing
    docker.holdPs(false)

    const again = await docker.start(home)
    try {
      const after = await clientOf(again)
      const detail = await after.ok((c) => c.workspaces.get({ params: { id: ws } }))
      expect(detail.runs.map((r) => r.id)).toEqual([run.id])
      expect(readFileSync(join(detail.workspace.files, 'work.txt'), 'utf8')).toBe('draft')
      await after.ok((c) => c.workspaces.remove({ params: { id: ws } }))
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Workspace を消している間に来た Run の開始とリセットは、削除中という理由で断る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const run = await ok(start())
    const ws = run.workspaceId
    await until(
      () => ok((c) => c.runs.get({ params: { id: run.id } })),
      (r) => r.status._tag !== 'running',
    )
    docker.holdPs()
    const removing = ok((c) => c.workspaces.remove({ params: { id: ws } }))
    await until(docker.psHeld, Boolean)
    const refused = { _tag: 'WorkspaceBusy', id: ws, reason: { _tag: 'removing' } }
    const refusedStart = await failure(start(ws))
    expect(refusedStart).toMatchObject(refused)
    // Web は、Host API のクライアントが返す WorkspaceBusy から文を作る
    expect(refusedStart).toBeInstanceOf(WorkspaceBusy)
    expect(await failure(reset(ws))).toMatchObject(refused)
    docker.holdPs(false)
    await removing
    expect(await failure(start(ws))).toMatchObject({ _tag: 'WorkspaceNotFound', id: ws })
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
    const first = await ok(start())
    const ws = first.workspaceId
    await until(
      () => ok((c) => c.runs.get({ params: { id: first.id } })),
      (r) => r.status._tag !== 'running',
    )
    docker.leftover(ws)
    expect(await failure(start(ws))).toMatchObject({ _tag: 'WorkspaceBusy', id: ws })
    expect((await ok((c) => c.runs.list())).map((r) => r.id)).toEqual([first.id])

    docker.allowRemove()
    docker.holdPs()
    const starting = ok(start(ws))
    await until(docker.psHeld, Boolean)
    const busy = await failure(start(ws))
    expect(busy).toMatchObject({ _tag: 'WorkspaceBusy', id: ws })
    const shown = [
      ...('reason' in busy && busy.reason._tag === 'running' ? [busy.reason.runId] : []),
      ...(await ok((c) => c.workspaces.list())).flatMap((w) => w.runningRunId ?? []),
    ]
    for (const id of shown) await ok((c) => c.runs.get({ params: { id } }))
    docker.holdPs(false)
    const next = await starting
    expect(await ok((c) => c.runs.get({ params: { id: next.id } }))).toMatchObject({
      workspaceId: ws,
    })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('途中で切られた要求と、ファイルの操作で失敗したリセットは、Workspace を塞いだままにしない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const finished = async (id: string) =>
      until(
        () => ok((c) => c.runs.get({ params: { id } })),
        (r) => r.status._tag !== 'running',
      )
    const run = await ok(start())
    const ws = run.workspaceId
    await finished(run.id)

    docker.holdPs()
    const aborted = new AbortController()
    const request = fetch(`${h.url}/api/workspaces/${ws}/reset`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.token}` },
      signal: aborted.signal,
    }).catch(() => undefined)
    await until(docker.psHeld, Boolean)
    aborted.abort()
    await request
    docker.holdPs(false)
    await finished((await ok(start(ws))).id)

    // root でも書けないよう、Host が一時ファイルを書く `tmp/` をファイルに替える
    const tmp = join(h.home, 'tmp')
    rmSync(tmp, { recursive: true, force: true })
    writeFileSync(tmp, '')
    expect(await failure(reset(ws))).not.toMatchObject({ _tag: 'WorkspaceBusy' })
    rmSync(tmp)
    expect(await ok(start(ws))).toMatchObject({ workspaceId: ws })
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
