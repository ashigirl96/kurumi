import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Occurrence, type Request, type SessionDetail } from '@kurumi/host-api'
import { Effect } from 'effect'

import { hostClient, until } from './testing/client.ts'
import { fakeDocker } from './testing/harness.ts'
import { kurumiTest, settled } from './testing/kurumi.ts'

const newHome = () => realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-host-')))

const sid = {
  one: '11111111-1111-4111-8111-111111111111',
  two: '22222222-2222-4222-8222-222222222222',
  three: '33333333-3333-4333-8333-333333333333',
  four: '44444444-4444-4444-8444-444444444444',
  five: '55555555-5555-4555-8555-555555555555',
}

const databaseOf = (home: string) => {
  const db = new Database(join(home, 'kurumi.db'))
  try {
    const tables = db
      .query<{ n: number }, []>("select count(*) as n from sqlite_master where type = 'table'")
      .get()!.n
    return {
      version: db.query<{ user_version: number }, []>('pragma user_version').get()!.user_version,
      tables,
      runs:
        tables === 0 ? 0 : db.query<{ n: number }, []>('select count(*) as n from runs').get()!.n,
    }
  } finally {
    db.close()
  }
}

test('kurumi.db のスキーマの版が Host の知る版より新しいか、版 4 より古いと、Host は何も変えずに版を挙げて止まる', async () => {
  const docker = fakeDocker()
  const home = newHome()
  try {
    for (const version of [99, 3]) {
      const db = new Database(join(home, 'kurumi.db'), { create: true })
      db.run(`pragma user_version = ${version}`)
      db.close()
      const exited = await docker.startThatExits(home)
      expect(exited.code).not.toBe(0)
      expect(exited.output).toContain(`schema version ${version}`)
      expect(databaseOf(home)).toEqual({ version, tables: 0, runs: 0 })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('kurumi.db が無いのに Session のディレクトリがあると、Host はそのディレクトリを挙げて止まり、ディレクトリを消さない', async () => {
  const docker = fakeDocker()
  const home = newHome()
  const dir = join(home, 'sessions', sid.four)
  try {
    mkdirSync(join(dir, 'projects'), { recursive: true })
    const exited = await docker.startThatExits(home)
    expect(exited.code).not.toBe(0)
    expect(exited.output).toContain(dir)
    expect(exited.output).toContain('not in a new kurumi.db')
    expect(databaseOf(home)).toEqual({ version: 0, tables: 0, runs: 0 })
    expect(existsSync(join(dir, 'projects'))).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

/** スキーマの手順 4 までを当てた `kurumi.db` */
const version4 = `
  create table sessions (id text primary key, created_at integer not null) strict;
  create table runs (
    seq integer primary key,
    id text not null unique,
    session_id text not null references sessions(id) on delete cascade,
    started_at integer not null,
    finished_at integer,
    status text not null check (status in ('running', 'succeeded', 'failed', 'interrupted')),
    reason text,
    interrupted_by text check (interrupted_by in ('user', 'host')),
    last_uuid text,
    detail text not null,
    sent text not null default '[]',
    occurrence_id text references occurrences(id) on delete set null,
    check ((status = 'failed') = (reason is not null)),
    check ((status = 'interrupted') = (interrupted_by is not null))
  ) strict;
  create index runs_by_session on runs (session_id);
  create index runs_by_occurrence on runs (occurrence_id);
  create table replies (
    seq integer primary key,
    run_id text not null references runs(id) on delete cascade,
    created_at integer not null,
    ok integer not null,
    error text,
    text text not null
  ) strict;
  create index replies_by_run on replies (run_id);
  create table messages (
    seq integer primary key,
    id text not null unique,
    session_id text not null references sessions(id) on delete cascade,
    text text not null,
    received_at integer not null,
    outcome text check (outcome in ('answered', 'read')),
    run_id text references runs(id),
    reply_seq integer references replies(seq),
    check ((outcome is null) = (run_id is null)),
    check ((outcome = 'answered') = (reply_seq is not null))
  ) strict;
  create index messages_by_session on messages (session_id);
  create index messages_by_run on messages (run_id);
  create table schedules (
    id text primary key,
    name text not null,
    prompt text not null,
    rule text not null,
    max_lateness_ms integer not null,
    paused integer not null,
    since integer not null,
    created_at integer not null,
    updated_at integer not null
  ) strict;
  create table occurrences (
    id text primary key,
    schedule_id text not null references schedules(id) on delete cascade,
    scheduled_at integer not null,
    recorded_at integer not null,
    prompt text,
    skipped text check (skipped in ('late', 'previousRunning')),
    check ((prompt is null) = (skipped is not null)),
    unique (schedule_id, scheduled_at)
  ) strict;
  pragma user_version = 4;`

const mid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`

/**
 * Session one: A を受けた Run に B が途中で渡り、A の Reply の後に C が届き、B と C に別々に答えた。どれにも答えない失敗の
 * Reply があり、D は返事なし、E は待ち。Session two: Occurrence の Run の Reply の後に、利用者の F に答えた。
 * Session three: Occurrence の Run が Reply を出さずに失敗した。Session four: Schedule を消した Occurrence の Run が
 * 答えた。Session five: Occurrence の Run が動いている間に Host が落ちた
 */
const writeVersion4 = (home: string) => {
  const db = new Database(join(home, 'kurumi.db'), { create: true, strict: true })
  db.run(version4)
  db.run(`
    insert into sessions values ('${sid.one}', 100), ('${sid.two}', 200), ('${sid.three}', 400), ('${sid.four}', 500), ('${sid.five}', 600);
    insert into schedules values ('sch-1', 'daily', 'summarize', '{"kind":"once","at":"2026-01-01T00:00"}', 1, 0, 0, 0, 0);
    insert into occurrences values
      ('occ-1', 'sch-1', 190, 200, 'summarize', null),
      ('occ-2', 'sch-1', 390, 400, 'summarize', null),
      ('occ-3', 'sch-1', 590, 600, 'summarize', null),
      ('occ-4', 'sch-1', 90, 95, null, 'late');
    insert into runs (id, session_id, started_at, finished_at, status, detail, sent) values
      ('run-1', '${sid.one}', 100, 180, 'succeeded', '{"events":[],"toolCalls":[]}', '[]');
    insert into runs (id, session_id, started_at, finished_at, status, detail, occurrence_id) values
      ('run-2', '${sid.two}', 200, 220, 'succeeded', '{"events":[],"toolCalls":[]}', 'occ-1'),
      ('run-3', '${sid.two}', 300, 320, 'succeeded', '{"events":[],"toolCalls":[]}', null),
      ('run-5', '${sid.four}', 500, 520, 'succeeded', '{"events":[],"toolCalls":[]}', null);
    insert into runs (id, session_id, started_at, finished_at, status, reason, detail, occurrence_id) values
      ('run-4', '${sid.three}', 400, 420, 'failed', 'the agent crashed', '{"events":[],"toolCalls":[]}', 'occ-2'),
      ('run-6', '${sid.five}', 600, null, 'running', null, '{"events":[],"toolCalls":[]}', 'occ-3');
    insert into replies (seq, run_id, created_at, ok, error, text) values
      (1, 'run-1', 120, 1, null, 'one'),
      (2, 'run-2', 210, 1, null, 'scheduled answer'),
      (3, 'run-1', 140, 1, null, 'b'),
      (4, 'run-1', 150, 1, null, 'c'),
      (5, 'run-1', 155, 0, 'error_max_turns', 'gave up'),
      (6, 'run-3', 310, 1, null, 'f'),
      (7, 'run-5', 510, 1, null, 'orphan');
    insert into messages (seq, id, session_id, text, received_at, outcome, run_id, reply_seq) values
      (1, '${mid(1)}', '${sid.one}', 'A', 100, 'answered', 'run-1', 1),
      (2, '${mid(2)}', '${sid.one}', 'B', 110, 'answered', 'run-1', 3),
      (3, '${mid(3)}', '${sid.one}', 'C', 130, 'answered', 'run-1', 4),
      (4, '${mid(6)}', '${sid.two}', 'F', 300, 'answered', 'run-3', 6),
      (5, '${mid(4)}', '${sid.one}', 'D', 160, 'read', 'run-1', null),
      (6, '${mid(5)}', '${sid.one}', 'E', 170, null, null, null);`)
  db.close()
}

const runOf = (o: Occurrence) =>
  o.outcome._tag === 'started' ? o.outcome.run?.id : o.outcome.reason

const shape = (x: SessionDetail['messages'][number]) =>
  x._tag === 'request'
    ? `${x.text} ${x.status._tag}${x.status._tag === 'answered' ? ` by ${x.reply?.text}` : ''}`
    : x._tag === 'reply'
      ? `${x.text} <- [${x.requestIds.join(',')}]`
      : `${x.text} (remark)`

test('手順 4 の kurumi.db を開くと、Message と Reply が今の順と対応を保って 1 本の会話に移り、答えた Request の無い Reply は Run の記録に移り、その後の Request と Reply も続けて記録される', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      writeVersion4(t.home)
      const { kurumi } = yield* t.open()

      const one = yield* kurumi.getSession(sid.one)
      expect(one.messages.map(shape)).toEqual([
        'A answered by one',
        'B answered by b',
        `one <- [${mid(1)}]`,
        'C answered by c',
        `b <- [${mid(2)}]`,
        `c <- [${mid(3)}]`,
        'D unanswered',
        'E pending',
      ])
      for (const r of one.messages)
        if (r._tag === 'request' && r.status._tag === 'answered')
          expect(r.status.replyId).toBe(r.reply!.id)
      expect(one.runs.map((r) => r.replies.map((p) => p.text))).toEqual([['one', 'b', 'c']])
      expect(one.runs[0]!.results).toEqual([
        { createdAt: 155, ok: false, error: 'error_max_turns', text: 'gave up' },
      ])

      const two = yield* kurumi.getSession(sid.two)
      const [scheduled] = two.messages
      expect(scheduled).toMatchObject({
        _tag: 'request',
        sessionId: sid.two,
        text: 'summarize',
        receivedAt: 200,
        origin: {
          _tag: 'occurrence',
          scheduleId: 'sch-1',
          scheduleName: 'daily',
          scheduledAt: 190,
          occurrenceId: 'occ-1',
          scheduleRemoved: false,
        },
        status: { _tag: 'answered', runId: 'run-2' },
      })
      expect(two.messages.map(shape)).toEqual([
        'summarize answered by scheduled answer',
        `scheduled answer <- [${scheduled!.id}]`,
        'F answered by f',
        `f <- [${mid(6)}]`,
      ])
      expect(two).not.toHaveProperty('occurrence')
      expect((yield* kurumi.getRun('run-2')).occurrence).toEqual({
        id: 'occ-1',
        scheduleId: 'sch-1',
      })

      const failed = yield* kurumi.getSession(sid.three)
      expect(failed.messages.map(shape)).toEqual(['summarize unanswered'])
      expect(failed.messages[0]).toMatchObject({
        origin: { occurrenceId: 'occ-2', scheduledAt: 390 },
        status: { _tag: 'unanswered', runId: 'run-4' },
      })
      const orphan = yield* kurumi.getSession(sid.four)
      expect(orphan.messages).toEqual([])
      expect(orphan.runs.map((r) => r.results)).toEqual([
        [{ createdAt: 510, ok: true, text: 'orphan' }],
      ])
      const crashed = yield* kurumi.getSession(sid.five)
      expect(crashed.runs[0]!.status).toEqual({ _tag: 'interrupted', by: 'host' })
      expect(crashed.messages).toEqual([
        expect.objectContaining({
          origin: expect.objectContaining({ occurrenceId: 'occ-3' }),
          status: { _tag: 'unanswered', runId: 'run-6' },
        }),
      ])
      expect(
        (yield* kurumi.getSchedule('sch-1')).occurrences
          .filter((o) => o.id.startsWith('occ-'))
          .map((o) => [o.id, runOf(o)]),
      ).toEqual([
        ['occ-3', 'run-6'],
        ['occ-2', 'run-4'],
        ['occ-1', 'run-2'],
        ['occ-4', 'late'],
      ])

      const g = yield* kurumi.sendMessage({ text: 'G', sessionId: sid.two })
      const agent = yield* t.sandbox.run(0)
      agent.read()
      agent.answer('g')
      yield* settled(kurumi, g.id)
      expect((yield* kurumi.getSession(sid.two)).messages.slice(4).map(shape)).toEqual([
        'G answered by g',
        `g <- [${g.id}]`,
      ])
    }),
  ))

const sendAndFinish =
  (docker: ReturnType<typeof fakeDocker>, ok: ReturnType<typeof hostClient>['ok']) => async () => {
    const startedBefore = docker.claudeArgs().length
    const message: Request = await ok((c) => c.messages.send({ payload: { text: 'hi' } }))
    if (message.status._tag !== 'delivered') throw new Error('the message was not handed to a run')
    const { runId } = message.status
    await until(
      () => docker.claudeArgs(),
      (lines) => lines.length === startedBefore + 1,
    )
    await ok((c) => c.runs.cancel({ params: { id: runId } }))
    await until(
      () => ok((c) => c.runs.get({ params: { id: runId } })),
      (r) => r.status._tag !== 'running',
    )
    return { sessionId: message.sessionId, runId }
  }

const sessionsFinished = async (docker: ReturnType<typeof fakeDocker>) => {
  const h = await docker.start()
  const ok = hostClient(h).ok
  await ok((c) => c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }))
  return { h, ok, ...(await sendAndFinish(docker, ok)()) }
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
    let trash: string
    try {
      expect(readdirSync(join(home, 'sessions'))).toEqual([])
      expect(await hostClient(afterRow).ok((c) => c.sessions.list())).toEqual([])
      const started = await sendAndFinish(docker, hostClient(afterRow).ok)()
      await afterRow.kill()
      deleteRow(home, started.sessionId)
      trash = `removed-${started.sessionId}`
      renameSync(join(home, 'sessions', started.sessionId), join(home, 'tmp', trash))
    } finally {
      await afterRow.kill()
    }
    const afterRename = await docker.start(home)
    try {
      expect(readdirSync(join(home, 'sessions'))).toEqual([])
      expect(readdirSync(join(home, 'tmp'))).not.toContain(trash)
      expect(await hostClient(afterRename).ok((c) => c.sessions.list())).toEqual([])
      expect(await hostClient(afterRename).ok((c) => c.runs.list())).toEqual([])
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
