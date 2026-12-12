import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'

import { kurumiDbPath, listSessionIds, sessionDir } from '../home.ts'

export const version7 = `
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
  create unique index runs_by_id_session on runs (id, session_id);
  create table messages (
    seq integer primary key,
    id text not null unique,
    session_id text not null references sessions(id) on delete cascade,
    kind text not null check (kind in ('request', 'reply', 'remark')),
    text text not null,
    created_at integer not null,
    outcome text check (outcome in ('answered', 'read')),
    reply_seq integer check (reply_seq > seq),
    reply_kind text check (reply_kind = 'reply'),
    run_id text,
    ok integer check (ok in (0, 1)),
    error text,
    schedule_id text,
    schedule_name text,
    scheduled_at integer,
    occurrence_id text check (
      (occurrence_id is null) = (schedule_id is null)
      and (occurrence_id is null) = (schedule_name is null)
      and (occurrence_id is null) = (scheduled_at is null)
      and (occurrence_id is null or kind = 'request')),
    unique (seq, kind, session_id, run_id),
    foreign key (run_id, session_id) references runs(id, session_id),
    foreign key (reply_seq, reply_kind, session_id, run_id) references messages(seq, kind, session_id, run_id),
    check ((reply_seq is null) = (reply_kind is null)),
    check (kind = 'request' or (outcome is null and reply_seq is null and run_id is not null)),
    check (kind <> 'request' or ((outcome is null) = (run_id is null) and (outcome is 'answered') = (reply_seq is not null))),
    check ((kind = 'reply') = (ok is not null)),
    check (kind = 'reply' or error is null)
  ) strict;
  create index messages_by_session on messages (session_id);
  create index messages_by_run on messages (run_id);
  create index messages_by_reply on messages (reply_seq);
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
    skipped text check (skipped in ('late', 'previousRunning')),
    unique (schedule_id, scheduled_at)
  ) strict;
  create table run_results (
    seq integer primary key,
    run_id text not null references runs(id) on delete cascade,
    created_at integer not null,
    ok integer not null check (ok in (0, 1)),
    error text,
    text text not null
  ) strict;
  create index run_results_by_run on run_results (run_id);`

/** 表の作り直しは外部キーを切って流すので、呼び手が切ってから呼ぶ */
const addAgents = (db: Database) => {
  const id = randomUUID()
  db.run(`
    create table agents (
      id text primary key,
      name text not null unique,
      created_at integer not null
    ) strict;
    create table default_agent (
      only_row integer primary key check (only_row = 1),
      agent_id text not null references agents(id)
    ) strict;`)
  db.query("insert into agents (id, name, created_at) values (?, 'default', ?)").run(id, Date.now())
  db.query('insert into default_agent (only_row, agent_id) values (1, ?)').run(id)
  db.run(
    'create table sessions_new (id text primary key, created_at integer not null, agent_id text not null references agents(id)) strict',
  )
  db.query(
    'insert into sessions_new (id, created_at, agent_id) select id, created_at, ? from sessions',
  ).run(id)
  db.run('drop table sessions')
  db.run('alter table sessions_new rename to sessions')
  db.run(`
    create table schedules_new (
      id text primary key,
      name text not null,
      prompt text not null,
      rule text not null,
      max_lateness_ms integer not null,
      paused integer not null,
      since integer not null,
      created_at integer not null,
      updated_at integer not null,
      agent_id text not null references agents(id)
    ) strict`)
  db.query(
    `insert into schedules_new (id, name, prompt, rule, max_lateness_ms, paused, since, created_at, updated_at, agent_id)
     select id, name, prompt, rule, max_lateness_ms, paused, since, created_at, updated_at, ? from schedules`,
  ).run(id)
  db.run('drop table schedules')
  db.run('alter table schedules_new rename to schedules')
}

/** 削除を始めた Agent の印。Host が落ちても残り、起動のたびに削除の続きを進める */
const addAgentDeleting = (db: Database) =>
  db.run(
    'alter table agents add column deleting integer not null default 0 check (deleting in (0, 1))',
  )

const steps: readonly ((db: Database) => void)[] = [addAgents, addAgentDeleting]

const baseline = 7
const latest = baseline + steps.length

export const migrate = (db: Database, home: string) => {
  const { user_version: current } = db
    .query<{ user_version: number }, []>('pragma user_version')
    .get()!
  if (current > latest)
    throw new Error(
      `${kurumiDbPath(home)} is at schema version ${current}, but this Host knows up to ${latest}; use the Host version that wrote it`,
    )
  if (current !== 0 && current < baseline)
    throw new Error(
      `${kurumiDbPath(home)} is at schema version ${current}, but this Host opens version ${baseline} or later; open it once with an earlier Host`,
    )
  const orphan = current === 0 ? listSessionIds(home)[0] : undefined
  if (orphan !== undefined)
    throw new Error(
      `${sessionDir(home, orphan)}: the session is not in a new kurumi.db, and removing the directories of sessions that are not in kurumi.db would delete its transcript`,
    )
  if (current === latest) return
  // 表の作り直しで子の行が消えないよう、外部キーはトランザクションの外で切る
  db.run('pragma foreign_keys = off')
  try {
    db.transaction(() => {
      if (current === 0) db.run(version7)
      for (const step of steps.slice(current === 0 ? 0 : current - baseline)) step(db)
      const broken = db.query('pragma foreign_key_check').all()
      if (broken.length > 0)
        throw new Error(`${kurumiDbPath(home)}: the migration broke a foreign key`)
      db.run(`pragma user_version = ${latest}`)
    })()
  } finally {
    db.run('pragma foreign_keys = on')
  }
}
