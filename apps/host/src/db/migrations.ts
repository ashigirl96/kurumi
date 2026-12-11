import type { Database } from 'bun:sqlite'

import { kurumiDbPath, listSessionIds, sessionDir } from '../home.ts'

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
  ) strict;`

type OldMessage = {
  seq: number
  id: string
  session_id: string
  text: string
  received_at: number
  outcome: 'answered' | 'read' | null
  run_id: string | null
  reply_seq: number | null
}

type OldReply = {
  seq: number
  session_id: string
  run_id: string
  created_at: number
  ok: number
  error: string | null
  text: string
  last_answered: number | null
}

const conversationLog = `
  create unique index runs_by_id_session on runs (id, session_id);
  create table conversation (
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
    unique (seq, kind, session_id, run_id),
    foreign key (run_id, session_id) references runs(id, session_id),
    foreign key (reply_seq, reply_kind, session_id, run_id) references conversation(seq, kind, session_id, run_id),
    check ((reply_seq is null) = (reply_kind is null)),
    check (kind = 'request' or (outcome is null and reply_seq is null and run_id is not null)),
    check (kind <> 'request' or ((outcome is null) = (run_id is null) and (outcome is 'answered') = (reply_seq is not null))),
    check ((kind = 'reply') = (ok is not null)),
    check (kind = 'reply' or error is null)
  ) strict;`

/**
 * 今の Message と Reply の 2 つの `seq` の順をそれぞれ保ったまま 1 本に縒る。
 * Reply は、答えた Message をすべて置いた後で、次の Message より先に作られていればその前に置く
 */
const mergeConversation = (db: Database) => {
  const messages = db
    .query<OldMessage, []>(
      'select seq, id, session_id, text, received_at, outcome, run_id, reply_seq from messages order by seq',
    )
    .all()
  const replies = db
    .query<OldReply, []>(
      `select r.seq, u.session_id, r.run_id, r.created_at, r.ok, r.error, r.text,
         (select max(m.seq) from messages m where m.reply_seq = r.seq) as last_answered
       from replies r join runs u on u.id = r.run_id order by r.seq`,
    )
    .all()
  const messagesOf = Map.groupBy(messages, (m) => m.session_id)
  const repliesOf = Map.groupBy(replies, (r) => r.session_id)
  const replySeq = new Map<number, number>()
  const order: (OldMessage | OldReply)[] = []
  for (const session of new Set([...messagesOf.keys(), ...repliesOf.keys()])) {
    const ms = messagesOf.get(session) ?? []
    const rs = repliesOf.get(session) ?? []
    let i = 0
    let j = 0
    while (i < ms.length || j < rs.length) {
      const m = ms[i]
      const r = rs[j]
      if (
        r !== undefined &&
        (m === undefined ||
          ((r.last_answered === null || r.last_answered < m.seq) && r.created_at < m.received_at))
      ) {
        replySeq.set(r.seq, order.length + 1)
        order.push(r)
        j++
      } else {
        order.push(m!)
        i++
      }
    }
  }
  const addReply = db.query(
    "insert into conversation (seq, id, session_id, kind, text, created_at, run_id, ok, error) values (?, ?, ?, 'reply', ?, ?, ?, ?, ?)",
  )
  const addRequest = db.query(
    "insert into conversation (seq, id, session_id, kind, text, created_at, outcome, run_id, reply_seq, reply_kind) values (?, ?, ?, 'request', ?, ?, ?, ?, ?, ?)",
  )
  // 答えた Reply を先に入れ、Request の外部キーがすでにある行を指すようにする
  order.forEach((e, k) => {
    if ('ok' in e)
      addReply.run(
        k + 1,
        String(e.seq),
        e.session_id,
        e.text,
        e.created_at,
        e.run_id,
        e.ok,
        e.error,
      )
  })
  order.forEach((e, k) => {
    if ('received_at' in e)
      addRequest.run(
        k + 1,
        e.id,
        e.session_id,
        e.text,
        e.received_at,
        e.outcome,
        e.run_id,
        e.reply_seq === null ? null : replySeq.get(e.reply_seq)!,
        e.reply_seq === null ? null : 'reply',
      )
  })
}

type OccurrenceRequest = {
  occurrence_id: string
  schedule_id: string
  schedule_name: string
  scheduled_at: number
  recorded_at: number
  prompt: string
  run_id: string
  session_id: string
  running: number
  reply_seq: number | null
}

/**
 * Occurrence の依頼の文を、その Run の Session の最初の Message として書く。Occurrence の Session では依頼が最初に
 * 書かれるはずだったので、表のどの `seq` より小さい `seq` を付ける
 */
const moveOccurrencePrompts = (db: Database) => {
  const rows = db
    .query<OccurrenceRequest, []>(
      `select o.id as occurrence_id, o.schedule_id, s.name as schedule_name, o.scheduled_at, o.recorded_at,
         o.prompt, r.id as run_id, r.session_id, r.status = 'running' as running,
         (select min(m.seq) from messages m where m.run_id = r.id and m.kind = 'reply') as reply_seq
       from occurrences o join schedules s on s.id = o.schedule_id join runs r on r.occurrence_id = o.id
       order by o.recorded_at desc`,
    )
    .all()
  let { seq } = db
    .query<{ seq: number }, []>('select coalesce(min(seq), 1) as seq from messages')
    .get()!
  const add = db.query(
    `insert into messages (seq, id, session_id, kind, text, created_at, outcome, run_id, reply_seq, reply_kind,
       schedule_id, schedule_name, scheduled_at, occurrence_id)
     values (?, ?, ?, 'request', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const send = db.query('update runs set sent = json_array(?) where id = ?')
  for (const o of rows) {
    const id = crypto.randomUUID()
    // 動いていた Run は、起動の後の照合が返事なしにする
    const outcome = o.reply_seq !== null ? 'answered' : o.running === 1 ? null : 'read'
    add.run(
      --seq,
      id,
      o.session_id,
      o.prompt,
      o.recorded_at,
      outcome,
      outcome === null ? null : o.run_id,
      o.reply_seq,
      o.reply_seq === null ? null : 'reply',
      o.schedule_id,
      o.schedule_name,
      o.scheduled_at,
      o.occurrence_id,
    )
    send.run(id, o.run_id)
  }
}

const steps: readonly ((db: Database) => void)[] = [
  // Session の会話を、記録の順を持つ 1 本の Message の表にする
  (db) => {
    db.run(conversationLog)
    mergeConversation(db)
    db.run(`
      drop table messages;
      drop table replies;
      alter table conversation rename to messages;
      create index messages_by_session on messages (session_id);
      create index messages_by_run on messages (run_id);
      create index messages_by_reply on messages (reply_seq);`)
  },
  // Occurrence の依頼の文を、Occurrence の Request として Session に移す。Schedule の欄は値で持ち、外部キーにしない
  (db) => {
    db.run(`
      alter table messages add column schedule_id text;
      alter table messages add column schedule_name text;
      alter table messages add column scheduled_at integer;
      alter table messages add column occurrence_id text check (
        (occurrence_id is null) = (schedule_id is null)
        and (occurrence_id is null) = (schedule_name is null)
        and (occurrence_id is null) = (scheduled_at is null)
        and (occurrence_id is null or kind = 'request'));`)
    moveOccurrencePrompts(db)
    // 古い表を消すと Run の occurrence_id が外部キーの動作で消えるので、控えて戻す
    db.run(`
      create temp table run_occurrences as select id, occurrence_id from runs where occurrence_id is not null;
      create table occurrences_without_prompt (
        id text primary key,
        schedule_id text not null references schedules(id) on delete cascade,
        scheduled_at integer not null,
        recorded_at integer not null,
        skipped text check (skipped in ('late', 'previousRunning')),
        unique (schedule_id, scheduled_at)
      ) strict;
      insert into occurrences_without_prompt select id, schedule_id, scheduled_at, recorded_at, skipped from occurrences;
      drop table occurrences;
      alter table occurrences_without_prompt rename to occurrences;
      update runs set occurrence_id = (select t.occurrence_id from run_occurrences t where t.id = runs.id)
        where id in (select id from run_occurrences);
      drop table run_occurrences;`)
  },
  // 答えた Request の無い処理の結果を、Reply でなく Run の記録に置く
  (db) =>
    db.run(`
      create table run_results (
        seq integer primary key,
        run_id text not null references runs(id) on delete cascade,
        created_at integer not null,
        ok integer not null check (ok in (0, 1)),
        error text,
        text text not null
      ) strict;
      create index run_results_by_run on run_results (run_id);
      create temp table unanswered as
        select seq from messages r where kind = 'reply' and not exists (select 1 from messages q where q.reply_seq = r.seq);
      insert into run_results (run_id, created_at, ok, error, text)
        select run_id, created_at, ok, error, text from messages where seq in (select seq from unanswered) order by seq;
      delete from messages where seq in (select seq from unanswered);
      drop table unanswered;`),
]

const baseline = 4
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
  db.transaction(() => {
    if (current === 0) db.run(version4)
    for (const step of steps.slice(current === 0 ? 0 : current - baseline)) step(db)
    db.run(`pragma user_version = ${latest}`)
  })()
}
