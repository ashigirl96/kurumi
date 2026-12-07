import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HostApi, type Message, type Run } from '@kurumi/host-api'
import { Effect, flow } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

import { fakeDocker, freePort, spawnHost } from './testing.ts'

type Client = HttpApiClient.ForApi<typeof HostApi>

const apiOf = (h: { readonly url: string; readonly token: string }) => {
  const call = <A, E>(f: (c: Client) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      HttpApiClient.make(HostApi, {
        baseUrl: h.url,
        transformClient: HttpClient.mapRequest(flow(HttpClientRequest.bearerToken(h.token))),
      }).pipe(Effect.flatMap(f), Effect.result, Effect.provide(FetchHttpClient.layer)),
    )
  return async <A, E>(f: (c: Client) => Effect.Effect<A, E>) => {
    const r = await call(f)
    if (r._tag === 'Failure') throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`)
    return r.success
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

const newHome = () => realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-host-')))

const sid = {
  one: '11111111-1111-4111-8111-111111111111',
  two: '22222222-2222-4222-8222-222222222222',
  three: '33333333-3333-4333-8333-333333333333',
}

const sent = {
  kind: 'sent',
  connection: 'anthropic',
  host: 'api.anthropic.com',
  port: 443,
  method: 'POST',
  path: '/v1/messages',
  status: 200,
} as const

const call = {
  id: 'toolu_1',
  name: 'Bash',
  input: { command: 'ls' },
  startedAt: 1_500,
  result: { isError: false, output: 'a.txt', finishedAt: 1_600 },
}

/** 古い Host が JSON に書いた Run の記録。`prompt` と、成功した Run の `result` を持っていた */
type Record = Omit<Run, 'status' | 'replies'> & {
  readonly prompt: string
  readonly status:
    | { readonly _tag: 'running' }
    | { readonly _tag: 'succeeded'; readonly result: string }
    | { readonly _tag: 'failed'; readonly reason: string }
    | { readonly _tag: 'interrupted'; readonly by: 'user' | 'host' }
  readonly seq?: number
  readonly uuid?: string
}

const legacy = (r: Record, extra: object = {}) => ({ ...r, ...extra })

const run = (id: string, sessionId: string, startedAt: number, rest: Partial<Record>): Record => ({
  id,
  prompt: `prompt of ${id}`,
  sessionId,
  startedAt,
  status: { _tag: 'running' },
  events: [],
  toolCalls: [],
  ...rest,
})

const records: Record[] = [
  run('aaaaaaaaaaa1', sid.one, 10_000, {
    seq: 2,
    uuid: '00000000-0000-4000-8000-000000000001',
    status: { _tag: 'succeeded', result: 'done' },
    finishedAt: 11_000,
    events: [sent],
    toolCalls: [call],
  }),
  run('aaaaaaaaaaa2', sid.one, 5_000, {
    seq: 4,
    status: { _tag: 'failed', reason: 'boom' },
    finishedAt: 5_500,
  }),
  run('bbbbbbbbbbb1', sid.two, 3_000, {
    seq: 1,
    status: { _tag: 'interrupted', by: 'user' },
    finishedAt: 3_100,
  }),
  run('bbbbbbbbbbb2', sid.two, 20_000, {
    uuid: '00000000-0000-4000-8000-000000000002',
    status: { _tag: 'running' },
  }),
  run('ccccccccccc1', sid.three, 1_000, {
    status: { _tag: 'interrupted', by: 'host' },
    finishedAt: 1_200,
  }),
  run('aaaaaaaaaaa3', sid.one, 30_000, { seq: 5, status: { _tag: 'running' } }),
]

const recordPath = (home: string, r: { id: string; sessionId: string }) =>
  join(home, 'sessions', r.sessionId, 'runs', `${r.id}.json`)

const seed = (home: string, rs: readonly Record[]) => {
  for (const r of rs) {
    mkdirSync(join(home, 'sessions', r.sessionId, 'runs'), { recursive: true })
    mkdirSync(join(home, 'sessions', r.sessionId, 'projects'), { recursive: true })
    writeFileSync(
      recordPath(home, r),
      JSON.stringify(legacy(r, { connectionNames: ['anthropic'], plugins: [{ name: 'github' }] })),
    )
  }
}

/** 取り込んだ Run は、成功なら Message に答えた Reply を 1 つ持ち、`prompt` と `result` は Run に残らない */
const shown = (r: Record): Run => {
  const { seq: _seq, uuid: _uuid, prompt: _prompt, status, ...rest } = r
  const replies: Run['replies'] =
    status._tag === 'succeeded'
      ? [
          {
            id: expect.any(String),
            runId: r.id,
            createdAt: r.finishedAt ?? r.startedAt,
            ok: true,
            text: status.result,
            messageIds: [expect.any(String)],
          },
        ]
      : []
  return {
    ...rest,
    replies,
    status:
      status._tag === 'running'
        ? { _tag: 'interrupted', by: 'host' }
        : status._tag === 'succeeded'
          ? { _tag: 'succeeded' }
          : status,
  }
}

/** `seq` の無い記録はどれより前で開始時刻の順、残りは `seq` の順 */
const oldestFirst = [
  'ccccccccccc1',
  'bbbbbbbbbbb2',
  'bbbbbbbbbbb1',
  'aaaaaaaaaaa1',
  'aaaaaaaaaaa2',
  'aaaaaaaaaaa3',
]

test('既存の JSON の Run の記録は、起動のときに 1 度だけ取り込まれ、Session と Run の一覧と詳細が記録のとおりに見え、JSON は残る', async () => {
  const docker = fakeDocker()
  const home = newHome()
  seed(home, records)
  const before = Object.fromEntries(records.map((r) => [r.id, readFileSync(recordPath(home, r))]))
  const h = await docker.start(home)
  try {
    const ok = apiOf(h)
    const byId = new Map(records.map((r) => [r.id, r]))
    const expected = oldestFirst.map((id) => shown(byId.get(id)!)).toReversed()
    expect(await ok((c) => c.runs.list())).toEqual(expected)
    for (const r of expected)
      expect(await ok((c) => c.runs.get({ params: { id: r.id } }))).toEqual(r)

    expect(await ok((c) => c.sessions.list())).toEqual([
      { id: sid.two, createdAt: 20_000 },
      { id: sid.one, createdAt: 10_000 },
      { id: sid.three, createdAt: 1_000 },
    ])
    const detail = await ok((c) => c.sessions.get({ params: { id: sid.one } }))
    expect(detail.runs).toEqual(expected.filter((r) => r.sessionId === sid.one))
    expect(detail.session).toEqual({ id: sid.one, createdAt: 10_000 })

    for (const r of records) expect(readFileSync(recordPath(home, r))).toEqual(before[r.id]!)
    expect(existsSync(join(home, 'kurumi.db'))).toBe(true)
  } finally {
    await h.kill()
  }

  const extra = run('ddddddddddd1', sid.one, 40_000, { seq: 9 })
  writeFileSync(recordPath(home, extra), JSON.stringify(extra))
  const again = await docker.start(home)
  try {
    const ok = apiOf(again)
    expect((await ok((c) => c.runs.list())).map((r) => r.id)).toEqual(oldestFirst.toReversed())
    expect(await ok((c) => c.sessions.list())).toHaveLength(3)

    const db = new Database(join(home, 'kurumi.db'))
    try {
      expect(db.query('select count(*) as n from messages where outcome is null').get()).toEqual({
        n: 0,
      })
      expect(
        db
          .query('select outcome, count(*) as n from messages group by outcome order by outcome')
          .all(),
      ).toEqual([
        { outcome: 'answered', n: 1 },
        { outcome: 'read', n: 5 },
      ])
    } finally {
      db.close()
    }
    await ok((c) =>
      c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }),
    )
    // 取り込んだ古いプロンプトは、次の Run に流れ直さない
    const accepted = await ok((c) =>
      c.messages.send({ payload: { text: 'new', sessionId: sid.three } }),
    )
    expect(accepted.status._tag).toBe('delivered')
    await until(
      () => ok((c) => c.messages.get({ params: { id: accepted.id } })),
      (m) => m.status._tag === 'answered',
    )
    expect(docker.received().map((m) => m.text)).toEqual(['new'])
  } finally {
    await again.stop()
    docker.remove()
  }
})

const databaseOf = (home: string) => {
  const db = new Database(join(home, 'kurumi.db'))
  try {
    return {
      version: db.query<{ user_version: number }, []>('pragma user_version').get()!.user_version,
      tables: db
        .query<{ n: number }, []>("select count(*) as n from sqlite_master where type = 'table'")
        .get()!.n,
    }
  } finally {
    db.close()
  }
}

test('読めない JSON と形の合わない JSON と記録の無い Session のディレクトリがあると、Host はそのファイルの path と理由を出して止まり、何も入れず、直せば取り込む', async () => {
  const docker = fakeDocker()
  const home = newHome()
  try {
    seed(home, records)
    const broken = recordPath(home, records[1]!)
    const cases: {
      readonly make: () => void
      readonly fix: () => void
      readonly path: string
      readonly reason: string
    }[] = [
      {
        make: () => writeFileSync(broken, '{"id":'),
        fix: () => writeFileSync(broken, JSON.stringify(records[1])),
        path: broken,
        reason: 'unreadable',
      },
      {
        make: () =>
          writeFileSync(broken, JSON.stringify({ ...records[1], startedAt: 'yesterday' })),
        fix: () => writeFileSync(broken, JSON.stringify(records[1])),
        path: broken,
        reason: 'not a Run record',
      },
      {
        make: () =>
          mkdirSync(join(home, 'sessions', '44444444-4444-4444-8444-444444444444', 'projects'), {
            recursive: true,
          }),
        fix: () =>
          rmSync(join(home, 'sessions', '44444444-4444-4444-8444-444444444444'), {
            recursive: true,
          }),
        path: join(home, 'sessions', '44444444-4444-4444-8444-444444444444'),
        reason: 'no Run record',
      },
    ]
    for (const c of cases) {
      c.make()
      const exited = await docker.startThatExits(home)
      expect(exited.code).not.toBe(0)
      expect(exited.output).toContain(c.path)
      expect(exited.output).toContain(c.reason)
      expect(databaseOf(home)).toEqual({ version: 0, tables: 0 })
      c.fix()
    }
    const h = await docker.start(home)
    try {
      expect((await apiOf(h)((c) => c.runs.list())).map((r) => r.id)).toEqual(
        oldestFirst.toReversed(),
      )
      expect(databaseOf(home).version).toBe(2)
    } finally {
      await h.kill()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('取り込みの途中で Host が kill -9 で落ちても、kurumi.db には何も入らないか全部入っていて、次の起動で取り込みを終える', async () => {
  const docker = fakeDocker()
  const home = newHome()
  const many = Array.from({ length: 2_000 }, (_, i) =>
    run(String(i).padStart(12, '0'), crypto.randomUUID(), i, {
      seq: i + 1,
      status: { _tag: 'succeeded', result: 'x'.repeat(200) },
      finishedAt: i + 1,
    }),
  )
  try {
    seed(home, many)
    const { proc } = spawnHost(
      'http://localhost:5173',
      { PATH: docker.env.PATH },
      home,
      await freePort(),
      'ignore',
    )
    while (!existsSync(join(home, 'kurumi.db'))) await Bun.sleep(1)
    proc.kill('SIGKILL')
    await proc.exited
    const { version, tables } = databaseOf(home)
    expect([0, 2]).toContain(version)
    if (version === 0) expect(tables).toBe(0)
    else {
      const db = new Database(join(home, 'kurumi.db'))
      expect(db.query('select count(*) as n from runs').get()).toEqual({ n: many.length })
      db.close()
    }

    const h = await docker.start(home)
    try {
      expect(await apiOf(h)((c) => c.runs.list())).toHaveLength(many.length)
    } finally {
      await h.kill()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('kurumi.db のスキーマの版が Host の知る版より新しいと、Host は何も変えずに版を挙げて止まる', async () => {
  const docker = fakeDocker()
  const home = newHome()
  try {
    const db = new Database(join(home, 'kurumi.db'), { create: true })
    db.run('pragma user_version = 99')
    db.close()
    const exited = await docker.startThatExits(home)
    expect(exited.code).not.toBe(0)
    expect(exited.output).toContain('schema version 99')
    expect(databaseOf(home)).toEqual({ version: 99, tables: 0 })
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

const sendAndFinish = (ok: ReturnType<typeof apiOf>) => async () => {
  const message: Message = await ok((c) => c.messages.send({ payload: { text: 'hi' } }))
  if (message.status._tag !== 'delivered') throw new Error('the message was not handed to a run')
  const { runId } = message.status
  await until(
    () => ok((c) => c.runs.get({ params: { id: runId } })),
    (r) => r.status._tag !== 'running',
  )
  return { sessionId: message.sessionId, runId }
}

const sessionsFinished = async (docker: ReturnType<typeof fakeDocker>) => {
  const h = await docker.start()
  const ok = apiOf(h)
  await ok((c) => c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }))
  return { h, ok, ...(await sendAndFinish(ok)()) }
}

const deleteRow = (home: string, sessionId: string) => {
  const db = new Database(join(home, 'kurumi.db'))
  db.run('pragma foreign_keys = on')
  db.query('delete from sessions where id = ?').run(sessionId)
  db.close()
}

test('Session を消す途中で落ちて、行が消えた後にディレクトリが sessions/ か tmp/ に残っても、起こし直すと残らず、Session は一覧に出ない', async () => {
  const docker = fakeDocker()
  const first = await sessionsFinished(docker)
  const home = first.h.home
  try {
    await first.h.kill()
    deleteRow(home, first.sessionId)
    expect(readdirSync(join(home, 'sessions'))).toEqual([first.sessionId])
    const afterRow = await docker.start(home)
    try {
      expect(readdirSync(join(home, 'sessions'))).toEqual([])
      expect(await apiOf(afterRow)((c) => c.sessions.list())).toEqual([])
      const started = await sendAndFinish(apiOf(afterRow))()
      await afterRow.kill()
      deleteRow(home, started.sessionId)
      mkdirSync(join(home, 'tmp'), { recursive: true })
      renameSync(
        join(home, 'sessions', started.sessionId),
        join(home, 'tmp', `removed-${started.sessionId}`),
      )
    } finally {
      await afterRow.kill()
    }
    const afterRename = await docker.start(home)
    try {
      expect(readdirSync(join(home, 'sessions'))).toEqual([])
      expect(readdirSync(join(home, 'tmp'))).toEqual([])
      expect(await apiOf(afterRename)((c) => c.sessions.list())).toEqual([])
      expect(await apiOf(afterRename)((c) => c.runs.list())).toEqual([])
    } finally {
      await afterRename.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('会話記録のディレクトリが無い Session も消せる', async () => {
  const docker = fakeDocker()
  const { h, ok, sessionId } = await sessionsFinished(docker)
  try {
    rmSync(join(h.home, 'sessions', sessionId), { recursive: true })
    await ok((c) => c.sessions.remove({ params: { id: sessionId } }))
    expect(await ok((c) => c.sessions.list())).toEqual([])
  } finally {
    await h.stop()
    docker.remove()
  }
})
