import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import type { Run, RunStatus, Session } from '@kurumi/host-api'

import { type LegacyRun, readLegacyRuns } from './import-json.ts'

type StoredSession = Omit<Session, 'runningRunId'>

type Detail = Pick<Run, 'events' | 'toolCalls'>

type RunRow = {
  id: string
  session_id: string
  started_at: number
  finished_at: number | null
  status: RunStatus['_tag']
  reason: string | null
  interrupted_by: 'user' | 'host' | null
  detail: string
  prompt: string | null
  result: string | null
}

const emptyDetail: Detail = { events: [], toolCalls: [] }

const statusOf = (r: RunRow): RunStatus =>
  r.status === 'succeeded'
    ? { _tag: 'succeeded', result: r.result ?? '' }
    : r.status === 'failed'
      ? { _tag: 'failed', reason: r.reason ?? '' }
      : r.status === 'interrupted'
        ? { _tag: 'interrupted', by: r.interrupted_by ?? 'host' }
        : { _tag: 'running' }

/** 動いている Run の `prompt`・`events`・`toolCalls` は終えるまで DB に無いので、空で返し、Host のメモリが埋める */
const toRun = (r: RunRow): Run => {
  const detail: Detail = JSON.parse(r.detail)
  return {
    id: r.id,
    prompt: r.prompt ?? '',
    sessionId: r.session_id,
    startedAt: r.started_at,
    ...(r.finished_at === null ? {} : { finishedAt: r.finished_at }),
    status: statusOf(r),
    ...detail,
  }
}

const statusColumns = (status: RunStatus) =>
  [
    status._tag,
    status._tag === 'failed' ? status.reason : null,
    status._tag === 'interrupted' ? status.by : null,
  ] as const

const runSelect = `
  select r.id, r.session_id, r.started_at, r.finished_at, r.status, r.reason, r.interrupted_by, r.detail,
    (select text from messages where run_id = r.id order by seq limit 1) as prompt,
    (select text from replies where run_id = r.id order by seq desc limit 1) as result
  from runs r`

const importRuns = (db: Database, runs: readonly LegacyRun[]) => {
  const addSession = db.query('insert or ignore into sessions (id, created_at) values (?, ?)')
  const addRun = db.query(
    'insert into runs (id, session_id, started_at, finished_at, status, reason, interrupted_by, last_uuid, detail) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const addReply = db.query<{ seq: number }, [string, number, string]>(
    'insert into replies (run_id, created_at, ok, text) values (?, ?, 1, ?) returning seq',
  )
  const addMessage = db.query(
    'insert into messages (id, session_id, text, received_at, outcome, run_id, reply_seq) values (?, ?, ?, ?, ?, ?, ?)',
  )
  for (const r of runs) {
    // 時計が戻っていても最初の Run が先に入るので、Session の作成時刻は最初の Run の開始時刻になる
    addSession.run(r.sessionId, r.startedAt)
    const status: RunStatus =
      r.status._tag === 'running' ? { _tag: 'interrupted', by: 'host' } : r.status
    addRun.run(
      r.id,
      r.sessionId,
      r.startedAt,
      r.finishedAt ?? null,
      ...statusColumns(status),
      r.uuid ?? null,
      JSON.stringify({ events: r.events, toolCalls: r.toolCalls } satisfies Detail),
    )
    // 取り込んだ Message は待ちにしない。古いプロンプトを次の Run に流し直さないため
    const replySeq =
      r.status._tag === 'succeeded'
        ? addReply.get(r.id, r.finishedAt ?? r.startedAt, r.status.result)!.seq
        : null
    addMessage.run(
      crypto.randomUUID(),
      r.sessionId,
      r.prompt,
      r.startedAt,
      replySeq === null ? 'read' : 'answered',
      r.id,
      replySeq,
    )
  }
}

const schema = `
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
    check ((status = 'failed') = (reason is not null)),
    check ((status = 'interrupted') = (interrupted_by is not null))
  ) strict;
  create index runs_by_session on runs (session_id);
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
  create index messages_by_run on messages (run_id);`

/** 順に並べた、スキーマを進める手順。`user_version` が手順の数と同じなら当て終えている。足すだけで、並べ替えと書き換えはしない */
const steps: readonly ((db: Database, legacy: readonly LegacyRun[]) => void)[] = [
  (db, legacy) => {
    db.run(schema)
    importRuns(db, legacy)
  },
]

const migrate = (db: Database, home: string) => {
  const { user_version: current } = db
    .query<{ user_version: number }, []>('pragma user_version')
    .get()!
  if (current > steps.length)
    throw new Error(
      `${join(home, 'kurumi.db')} is at schema version ${current}, but this Host knows up to ${steps.length}; use the Host version that wrote it`,
    )
  // 時間のかかる読みはトランザクションの前に済ませ、読めない記録があれば何も書かずに止める
  const legacy = current === 0 ? readLegacyRuns(home) : []
  db.transaction(() => {
    for (const step of steps.slice(current)) step(db, legacy)
    db.run(`pragma user_version = ${steps.length}`)
  })()
}

const synchronousNames = ['off', 'normal', 'full', 'extra']

/** Host の 1 本の接続で、Session・Run・Message・Reply を置く。ここだけが PRAGMA を設定し、スキーマを当てる */
export const openKurumiDb = (home: string) => {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, 'kurumi.db')
  const db = new Database(path, { create: true, strict: true })
  try {
    chmodSync(path, 0o600)
    db.run('pragma journal_mode = wal')
    db.run('pragma synchronous = full')
    db.run('pragma foreign_keys = on')
    migrate(db, home)
  } catch (e) {
    db.close()
    throw e
  }

  const runs = (where: string, ...params: string[]) =>
    db
      .query<RunRow, string[]>(`${runSelect} ${where} order by r.seq desc`)
      .all(...params)
      .map(toRun)

  const sessions = (clause: string, ...params: string[]) =>
    db
      .query<{ id: string; created_at: number }, string[]>(
        `select id, created_at from sessions ${clause}`,
      )
      .all(...params)
      .map((s): StoredSession => ({ id: s.id, createdAt: s.created_at }))

  const beginRun = db.transaction(
    (b: {
      readonly sessionId: string
      readonly newSession: boolean
      readonly runId: string
      readonly messageId: string
      readonly prompt: string
      readonly now: number
    }) => {
      if (b.newSession)
        db.query('insert into sessions (id, created_at) values (?, ?)').run(b.sessionId, b.now)
      db.query('insert into messages (id, session_id, text, received_at) values (?, ?, ?, ?)').run(
        b.messageId,
        b.sessionId,
        b.prompt,
        b.now,
      )
      db.query(
        "insert into runs (id, session_id, started_at, status, detail) values (?, ?, ?, 'running', ?)",
      ).run(b.runId, b.sessionId, b.now, JSON.stringify(emptyDetail))
    },
  )

  const finishRun = db.transaction(
    (f: {
      readonly runId: string
      readonly status: Exclude<RunStatus, { _tag: 'running' }>
      readonly finishedAt: number
      readonly lastUuid: string | null
      readonly detail: Detail
      readonly messageIds: readonly string[]
    }) => {
      db.query(
        'update runs set status = ?, reason = ?, interrupted_by = ?, finished_at = ?, last_uuid = ?, detail = ? where id = ?',
      ).run(...statusColumns(f.status), f.finishedAt, f.lastUuid, JSON.stringify(f.detail), f.runId)
      const ids = JSON.stringify(f.messageIds)
      if (f.status._tag === 'succeeded') {
        const reply = db
          .query<{ seq: number }, [string, number, string]>(
            'insert into replies (run_id, created_at, ok, text) values (?, ?, 1, ?) returning seq',
          )
          .get(f.runId, f.finishedAt, f.status.result)!
        db.query(
          "update messages set outcome = 'answered', run_id = ?, reply_seq = ? where id in (select value from json_each(?))",
        ).run(f.runId, reply.seq, ids)
      } else
        db.query(
          "update messages set outcome = 'read', run_id = ? where id in (select value from json_each(?))",
        ).run(f.runId, ids)
    },
  )

  const interruptRunning = db.transaction(() => {
    db.run(
      `update messages set outcome = 'read',
         run_id = (select r.id from runs r where r.session_id = messages.session_id and r.status = 'running')
       where outcome is null and session_id in (select session_id from runs where status = 'running')`,
    )
    db.run(
      "update runs set status = 'interrupted', interrupted_by = 'host' where status = 'running'",
    )
  })

  return {
    pragmas: () => ({
      journal_mode: db.query<{ journal_mode: string }, []>('pragma journal_mode').get()!
        .journal_mode,
      synchronous:
        synchronousNames[
          db.query<{ synchronous: number }, []>('pragma synchronous').get()!.synchronous
        ],
      foreign_keys:
        db.query<{ foreign_keys: number }, []>('pragma foreign_keys').get()!.foreign_keys === 1
          ? 'on'
          : 'off',
    }),

    /** 新しい順 */
    runs: () => runs(''),
    runsOfSession: (sessionId: string) => runs('where r.session_id = ?', sessionId),
    run: (id: string) => runs('where r.id = ?', id)[0],
    messageText: (id: string) =>
      db.query<{ text: string }, [string]>('select text from messages where id = ?').get(id)?.text,

    /** 最後の assistant の uuid。会話の続きを検査する */
    latestUuid: (sessionId: string) =>
      db
        .query<{ last_uuid: string }, [string]>(
          'select last_uuid from runs where session_id = ? and last_uuid is not null order by seq desc limit 1',
        )
        .get(sessionId)?.last_uuid,

    sessions: () => sessions('order by created_at desc, rowid'),
    session: (id: string) => sessions('where id = ?', id)[0],
    sessionIds: () =>
      new Set(
        db
          .query<{ id: string }, []>('select id from sessions')
          .all()
          .map((s) => s.id),
      ),

    beginRun,
    finishRun,
    interruptRunning,
    deleteSession: (id: string) => db.query('delete from sessions where id = ?').run(id),

    close: () => db.close(),
  }
}
