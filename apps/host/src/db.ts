import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'

import type {
  Occurrence,
  Remark,
  Reply,
  Request,
  RequestStatus,
  Run,
  RunStatus,
  ScheduleRule,
  Session,
  UnmatchedResult,
} from '@kurumi/host-api'

import { kurumiDbPath } from './home.ts'
import { type LegacyRun, readLegacyRuns } from './import-json.ts'
import { type Decision, decide } from './schedules/decision.ts'

export const newId = () => randomBytes(6).toString('hex')

type StoredSession = Omit<Session, 'runningRunId'>

export type OccurrenceIds = {
  readonly occurrenceId: string
  readonly requestId: string
  readonly sessionId: string
  readonly runId: string
}

type Detail = Pick<Run, 'events' | 'toolCalls'>

/** 処理中と待ちは Host のメモリから導くので、記録に残る返事済みと返事なしだけを持つ */
export type StoredRequest = Omit<Request, 'status'> & {
  readonly outcome?: Extract<RequestStatus, { readonly _tag: 'answered' | 'unanswered' }>
}

export type StoredMessage = StoredRequest | Reply | Remark

export type StoredSchedule = {
  readonly id: string
  readonly name: string
  readonly prompt: string
  readonly rule: ScheduleRule
  readonly maxLatenessMs: number
  readonly paused: boolean
  readonly since: number
  readonly occurred: boolean
  readonly createdAt: number
  readonly updatedAt: number
}

type ScheduleRow = {
  id: string
  name: string
  prompt: string
  rule: string
  max_lateness_ms: number
  paused: number
  since: number
  occurred: number
  created_at: number
  updated_at: number
}

type RunRow = {
  id: string
  session_id: string
  started_at: number
  finished_at: number | null
  status: RunStatus['_tag']
  reason: string | null
  interrupted_by: 'user' | 'host' | null
  detail: string
  occurrence_id: string | null
  occurrence_schedule_id: string | null
}

type OccurrenceRow = {
  id: string
  schedule_id: string
  scheduled_at: number
  recorded_at: number
  skipped: 'late' | 'previousRunning' | null
  run_id: string | null
  session_id: string | null
  status: RunStatus['_tag'] | null
  reason: string | null
  interrupted_by: 'user' | 'host' | null
}

type MessageRow = {
  seq: number
  id: string
  session_id: string
  kind: 'request' | 'reply' | 'remark'
  text: string
  created_at: number
  outcome: 'answered' | 'read' | null
  run_id: string | null
  reply_seq: number | null
  reply_id: string | null
  ok: number | null
  error: string | null
  request_ids: string | null
  schedule_id: string | null
  schedule_name: string | null
  scheduled_at: number | null
  occurrence_id: string | null
  schedule_removed: number | null
}

const emptyDetail: Detail = { events: [], toolCalls: [] }

const statusOf = (r: Pick<RunRow, 'status' | 'reason' | 'interrupted_by'>): RunStatus =>
  r.status === 'succeeded'
    ? { _tag: 'succeeded' }
    : r.status === 'failed'
      ? { _tag: 'failed', reason: r.reason ?? '' }
      : r.status === 'interrupted'
        ? { _tag: 'interrupted', by: r.interrupted_by ?? 'host' }
        : { _tag: 'running' }

/** 動いている Run の `events`・`toolCalls` は終えるまで DB に無いので、空で返し、Host のメモリが埋める */
const toRun = (
  r: RunRow,
  agentMessages: readonly (Reply | Remark)[],
  results: readonly UnmatchedResult[],
): Run => {
  const detail: Detail = JSON.parse(r.detail)
  return {
    id: r.id,
    sessionId: r.session_id,
    startedAt: r.started_at,
    ...(r.finished_at === null ? {} : { finishedAt: r.finished_at }),
    status: statusOf(r),
    replies: agentMessages.filter((m) => m._tag === 'reply'),
    remarks: agentMessages.filter((m) => m._tag === 'remark'),
    results,
    ...(r.occurrence_id === null
      ? {}
      : { occurrence: { id: r.occurrence_id, scheduleId: r.occurrence_schedule_id! } }),
    ...detail,
  }
}

const toOccurrence = (r: OccurrenceRow): Occurrence => ({
  id: r.id,
  scheduleId: r.schedule_id,
  scheduledAt: r.scheduled_at,
  recordedAt: r.recorded_at,
  outcome:
    r.skipped !== null
      ? { _tag: 'skipped', reason: r.skipped }
      : {
          _tag: 'started',
          ...(r.run_id === null
            ? {}
            : {
                run: {
                  id: r.run_id,
                  sessionId: r.session_id!,
                  status: statusOf({
                    status: r.status!,
                    reason: r.reason,
                    interrupted_by: r.interrupted_by,
                  }),
                },
              }),
        },
})

type ResultRow = {
  run_id: string
  created_at: number
  ok: number
  error: string | null
  text: string
}

const toResult = (r: ResultRow): UnmatchedResult => ({
  createdAt: r.created_at,
  ok: r.ok === 1,
  ...(r.error === null ? {} : { error: r.error }),
  text: r.text,
})

const toRuns = (
  rows: readonly RunRow[],
  agentMessages: readonly (Reply | Remark)[],
  results: readonly ResultRow[],
) => {
  const agentMessagesOf = Map.groupBy(agentMessages, (m) => m.runId)
  const resultsOf = Map.groupBy(results, (r) => r.run_id)
  return rows.map((r) =>
    toRun(r, agentMessagesOf.get(r.id) ?? [], (resultsOf.get(r.id) ?? []).map(toResult)),
  )
}

const toReply = (r: MessageRow): Reply => ({
  _tag: 'reply',
  id: r.id,
  runId: r.run_id!,
  createdAt: r.created_at,
  ok: r.ok === 1,
  ...(r.error === null ? {} : { error: r.error }),
  text: r.text,
  requestIds: JSON.parse(r.request_ids!),
})

const toRemark = (r: MessageRow): Remark => ({
  _tag: 'remark',
  id: r.id,
  runId: r.run_id!,
  createdAt: r.created_at,
  text: r.text,
})

const toAgentMessage = (r: MessageRow) => (r.kind === 'reply' ? toReply(r) : toRemark(r))

const toRequest = (m: MessageRow, reply: Reply | undefined): StoredRequest => ({
  _tag: 'request',
  id: m.id,
  sessionId: m.session_id,
  origin:
    m.schedule_id === null
      ? { _tag: 'user' }
      : {
          _tag: 'occurrence',
          scheduleId: m.schedule_id,
          scheduleName: m.schedule_name!,
          scheduledAt: m.scheduled_at!,
          occurrenceId: m.occurrence_id!,
          scheduleRemoved: m.schedule_removed === 1,
        },
  text: m.text,
  receivedAt: m.created_at,
  ...(reply === undefined ? {} : { reply }),
  ...(m.outcome === 'answered'
    ? { outcome: { _tag: 'answered', runId: m.run_id!, replyId: m.reply_id! } }
    : m.outcome === 'read'
      ? { outcome: { _tag: 'unanswered', runId: m.run_id! } }
      : {}),
})

const toSchedule = (r: ScheduleRow): StoredSchedule => ({
  id: r.id,
  name: r.name,
  prompt: r.prompt,
  rule: JSON.parse(r.rule),
  maxLatenessMs: r.max_lateness_ms,
  paused: r.paused === 1,
  since: r.since,
  occurred: r.occurred === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

const statusColumns = (status: RunStatus) =>
  [
    status._tag,
    status._tag === 'failed' ? status.reason : null,
    status._tag === 'interrupted' ? status.by : null,
  ] as const

const runSelect = `
  select r.id, r.session_id, r.started_at, r.finished_at, r.status, r.reason, r.interrupted_by, r.detail,
    r.occurrence_id, o.schedule_id as occurrence_schedule_id
  from runs r left join occurrences o on o.id = r.occurrence_id`

const messageSelect = `
  select m.seq, m.id, m.session_id, m.kind, m.text, m.created_at, m.outcome, m.run_id, m.reply_seq,
    m.ok, m.error, a.id as reply_id,
    m.schedule_id, m.schedule_name, m.scheduled_at, m.occurrence_id,
    not exists (select 1 from schedules s where s.id = m.schedule_id) as schedule_removed,
    case m.kind when 'reply' then
      (select json_group_array(id) from (select q.id from messages q where q.reply_seq = m.seq order by q.seq))
    end as request_ids
  from messages m left join messages a on a.seq = m.reply_seq`

const scheduleSelect = `
  select s.id, s.name, s.prompt, s.rule, s.max_lateness_ms, s.paused, s.since, s.created_at, s.updated_at,
    exists (select 1 from occurrences o where o.schedule_id = s.id) as occurred
  from schedules s`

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

/** 順に並べた、スキーマを進める手順。`user_version` が手順の数と同じなら当て終えている。足すだけで、並べ替えと書き換えはしない */
const steps: readonly ((db: Database, legacy: readonly LegacyRun[]) => void)[] = [
  (db, legacy) => {
    db.run(schema)
    importRuns(db, legacy)
  },
  // Run が引き受けた Message の id（JSON の配列）。Host が落ちたとき、引き受けていない待ちの Message を返事なしにしないため
  (db) => db.run("alter table runs add column sent text not null default '[]'"),
  (db) =>
    db.run(`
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
      ) strict;`),
  (db) =>
    db.run(`
      alter table runs add column occurrence_id text references occurrences(id) on delete set null;
      create index runs_by_occurrence on runs (occurrence_id);`),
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

const migrate = (db: Database, home: string) => {
  const { user_version: current } = db
    .query<{ user_version: number }, []>('pragma user_version')
    .get()!
  if (current > steps.length)
    throw new Error(
      `${kurumiDbPath(home)} is at schema version ${current}, but this Host knows up to ${steps.length}; use the Host version that wrote it`,
    )
  // 時間のかかる読みはトランザクションの前に済ませ、読めない記録があれば何も書かずに止める
  const legacy = current === 0 ? readLegacyRuns(home) : []
  db.transaction(() => {
    for (const step of steps.slice(current)) step(db, legacy)
    db.run(`pragma user_version = ${steps.length}`)
  })()
}

const synchronousNames = ['off', 'normal', 'full', 'extra']

export const openKurumiDb = (home: string) => {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = kurumiDbPath(home)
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

  const messageRows = (where: string, ...params: (string | number)[]) =>
    db
      .query<MessageRow, (string | number)[]>(`${messageSelect} ${where} order by m.seq`)
      .all(...params)

  const agentMessages = (where: string, ...params: string[]) =>
    messageRows(`where m.kind in ('reply', 'remark') and ${where}`, ...params).map(toAgentMessage)

  const results = (where: string, ...params: string[]) =>
    db
      .query<ResultRow, string[]>(
        `select run_id, created_at, ok, error, text from run_results where ${where} order by seq`,
      )
      .all(...params)

  const runRows = (where: string, ...params: string[]) =>
    db.query<RunRow, string[]>(`${runSelect} ${where} order by r.seq desc`).all(...params)

  const sessions = (clause: string, ...params: string[]) =>
    db
      .query<{ id: string; created_at: number }, string[]>(
        `select id, created_at from sessions ${clause}`,
      )
      .all(...params)
      .map((s): StoredSession => ({ id: s.id, createdAt: s.created_at }))

  const acceptMessage = db.transaction(
    (m: {
      readonly sessionId: string
      readonly newSession: boolean
      readonly id: string
      readonly text: string
      readonly now: number
      readonly runId?: string | undefined
    }) => {
      if (m.newSession)
        db.query('insert into sessions (id, created_at) values (?, ?)').run(m.sessionId, m.now)
      db.query(
        "insert into messages (id, session_id, kind, text, created_at) values (?, ?, 'request', ?, ?)",
      ).run(m.id, m.sessionId, m.text, m.now)
      if (m.runId === undefined) return
      // 渡したのに `sent` に無い Message は、落ちた後の照合の対象から外れて、読まれたのに待ちのまま残る
      const { changes } = db
        .query(
          "update runs set sent = json_insert(sent, '$[#]', ?) where id = ? and status = 'running'",
        )
        .run(m.id, m.runId)
      if (changes !== 1) throw new Error(`run ${m.runId} is not running`)
    },
  )

  const beginRun = db.transaction(
    (b: {
      readonly runId: string
      readonly sessionId: string
      readonly sent: readonly string[]
      readonly now: number
    }) => {
      db.query(
        "insert into runs (id, session_id, started_at, status, detail, sent) values (?, ?, ?, 'running', ?, ?)",
      ).run(b.runId, b.sessionId, b.now, JSON.stringify(emptyDetail), JSON.stringify(b.sent))
    },
  )

  /** Run に渡した Request に 1 つも当たらない結果は Reply にせず Run の記録に置く */
  const recordResult = db.transaction(
    (r: {
      readonly runId: string
      readonly createdAt: number
      readonly ok: boolean
      readonly error: string | undefined
      readonly text: string
      readonly answered: readonly string[]
    }): 'reply' | 'unmatched' => {
      const answered = db
        .query<{ id: string }, [string, string]>(
          `select m.id from messages m join runs u on u.id = ?1 and u.session_id = m.session_id
           where m.kind = 'request' and m.outcome is null
             and m.id in (select value from json_each(u.sent))
             and m.id in (select value from json_each(?2))`,
        )
        .all(r.runId, JSON.stringify(r.answered))
        .map((m) => m.id)
      if (answered.length === 0) {
        db.query(
          'insert into run_results (run_id, created_at, ok, error, text) values (?, ?, ?, ?, ?)',
        ).run(r.runId, r.createdAt, r.ok ? 1 : 0, r.error ?? null, r.text)
        return 'unmatched'
      }
      const { seq } = db
        .query<{ seq: number }, [string, string, number, string, number, string | null]>(
          `insert into messages (id, session_id, kind, text, created_at, run_id, ok, error)
           select ?1, session_id, 'reply', ?4, ?3, id, ?5, ?6 from runs where id = ?2 returning seq`,
        )
        .get(crypto.randomUUID(), r.runId, r.createdAt, r.text, r.ok ? 1 : 0, r.error ?? null)!
      db.query(
        `update messages set outcome = 'answered', run_id = ?1, reply_seq = ?2, reply_kind = 'reply'
         where id in (select value from json_each(?3))`,
      ).run(r.runId, seq, JSON.stringify(answered))
      return 'reply'
    },
  )

  const finishRun = db.transaction(
    (f: {
      readonly runId: string
      readonly status: Exclude<RunStatus, { _tag: 'running' }>
      readonly finishedAt: number
      readonly lastUuid: string | null
      readonly detail: Detail
      readonly unread: ReadonlySet<string>
    }) => {
      db.query(
        'update runs set status = ?, reason = ?, interrupted_by = ?, finished_at = ?, last_uuid = ?, detail = ? where id = ?',
      ).run(...statusColumns(f.status), f.finishedAt, f.lastUuid, JSON.stringify(f.detail), f.runId)
      // 渡したのに Reply が付かなかった Message は、Agent が読んだかもしれないので、渡し直さない
      db.query(
        `update messages set outcome = 'read', run_id = ?1
         where outcome is null
           and id in (select value from json_each((select sent from runs where id = ?1)))
           and (schedule_id is not null or id not in (select value from json_each(?2)))`,
      ).run(f.runId, JSON.stringify([...f.unread]))
    },
  )

  const interruptRunning = db.transaction((unread: ReadonlySet<string>) => {
    db.query(
      `update messages set outcome = 'read',
         run_id = (select r.id from runs r, json_each(r.sent) j where r.status = 'running' and j.value = messages.id)
       where outcome is null
         and exists (select 1 from runs r, json_each(r.sent) j where r.status = 'running' and j.value = messages.id)
         and (schedule_id is not null or id not in (select value from json_each(?)))`,
    ).run(JSON.stringify([...unread]))
    db.run(
      "update runs set status = 'interrupted', interrupted_by = 'host' where status = 'running'",
    )
  })

  const scheduleById = (id: string) => {
    const row = db.query<ScheduleRow, [string]>(`${scheduleSelect} where s.id = ?`).get(id)
    return row === null ? undefined : toSchedule(row)
  }

  const previousRunning = (scheduleId: string) =>
    db
      .query<{ running: number }, [string]>(
        `select exists (
           select 1 from runs r join occurrences o on o.id = r.occurrence_id
           where o.schedule_id = ? and r.status = 'running'
         ) as running`,
      )
      .get(scheduleId)!.running === 1

  const hasOccurrence = (scheduleId: string, scheduledAt: number) =>
    db
      .query<{ found: number }, [string, number]>(
        'select 1 as found from occurrences where schedule_id = ? and scheduled_at = ?',
      )
      .get(scheduleId, scheduledAt) !== null

  const sweepSchedule = db.transaction(
    (
      scheduleId: string,
      now: number,
      ids: OccurrenceIds,
    ): { readonly schedule: StoredSchedule; readonly decision: Decision } | undefined => {
      const schedule = scheduleById(scheduleId)
      if (schedule === undefined) return undefined
      const decision = decide(
        schedule,
        now,
        (at) => hasOccurrence(scheduleId, at),
        previousRunning(scheduleId),
      )
      if (decision._tag === 'skip')
        db.query(
          'insert into occurrences (id, schedule_id, scheduled_at, recorded_at, skipped) values (?, ?, ?, ?, ?)',
        ).run(ids.occurrenceId, scheduleId, decision.scheduledAt, now, decision.reason)
      if (decision._tag === 'start') {
        db.query('insert into sessions (id, created_at) values (?, ?)').run(ids.sessionId, now)
        db.query(
          'insert into occurrences (id, schedule_id, scheduled_at, recorded_at) values (?, ?, ?, ?)',
        ).run(ids.occurrenceId, scheduleId, decision.scheduledAt, now)
        db.query(
          `insert into messages (id, session_id, kind, text, created_at, schedule_id, schedule_name, scheduled_at, occurrence_id)
           values (?, ?, 'request', ?, ?, ?, ?, ?, ?)`,
        ).run(
          ids.requestId,
          ids.sessionId,
          schedule.prompt,
          now,
          scheduleId,
          schedule.name,
          decision.scheduledAt,
          ids.occurrenceId,
        )
        db.query(
          "insert into runs (id, session_id, started_at, status, detail, sent, occurrence_id) values (?, ?, ?, 'running', ?, json_array(?), ?)",
        ).run(
          ids.runId,
          ids.sessionId,
          now,
          JSON.stringify(emptyDetail),
          ids.requestId,
          ids.occurrenceId,
        )
      }
      return { schedule, decision }
    },
  )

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
    runs: () => toRuns(runRows(''), agentMessages('true'), results('true')),
    runsOfSession: (sessionId: string) =>
      toRuns(
        runRows('where r.session_id = ?', sessionId),
        agentMessages('m.session_id = ?', sessionId),
        results('run_id in (select id from runs where session_id = ?)', sessionId),
      ),
    run: (id: string) =>
      toRuns(
        runRows('where r.id = ?', id),
        agentMessages('m.run_id = ?', id),
        results('run_id = ?', id),
      )[0],

    /** 記録した順 */
    messagesOfSession: (sessionId: string): StoredMessage[] => {
      const rows = messageRows('where m.session_id = ?', sessionId)
      const bySeq = new Map(rows.filter((m) => m.kind === 'reply').map((m) => [m.seq, toReply(m)]))
      return rows.map((m) =>
        m.kind === 'reply'
          ? bySeq.get(m.seq)!
          : m.kind === 'remark'
            ? toRemark(m)
            : toRequest(m, m.reply_seq === null ? undefined : bySeq.get(m.reply_seq)),
      )
    },
    request: (id: string) => {
      const m = messageRows("where m.id = ? and m.kind = 'request'", id)[0]
      if (m === undefined) return undefined
      return toRequest(
        m,
        m.reply_seq === null
          ? undefined
          : messageRows('where m.seq = ?', m.reply_seq).map(toReply)[0],
      )
    },
    pendingMessages: (sessionId: string) =>
      db
        .query<{ id: string; text: string }, [string]>(
          "select id, text from messages where session_id = ? and kind = 'request' and schedule_id is null and outcome is null order by seq",
        )
        .all(sessionId),
    pendingAmong: (ids: readonly string[]) =>
      db
        .query<{ id: string }, [string]>(
          'select id from messages where outcome is null and id in (select value from json_each(?)) order by seq',
        )
        .all(JSON.stringify(ids))
        .map((m) => m.id),
    runningRuns: () =>
      db
        .query<{ id: string; session_id: string; sent: string }, []>(
          "select id, session_id, sent from runs where status = 'running'",
        )
        .all()
        .map((r): { id: string; sessionId: string; sent: string[] } => ({
          id: r.id,
          sessionId: r.session_id,
          sent: JSON.parse(r.sent),
        })),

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

    acceptMessage,
    /** Run と Session が食い違えば外部キーで断る */
    recordRemark: (r: {
      readonly runId: string
      readonly sessionId: string
      readonly text: string
      readonly now: number
    }): Remark => {
      const id = crypto.randomUUID()
      db.query(
        "insert into messages (id, session_id, kind, text, created_at, run_id) values (?, ?, 'remark', ?, ?, ?)",
      ).run(id, r.sessionId, r.text, r.now, r.runId)
      return { _tag: 'remark', id, runId: r.runId, createdAt: r.now, text: r.text }
    },
    beginRun,
    recordResult,
    finishRun,
    interruptRunning,
    deleteSession: (id: string) => db.query('delete from sessions where id = ?').run(id),

    schedules: () =>
      db
        .query<ScheduleRow, []>(`${scheduleSelect} order by s.created_at desc, s.rowid desc`)
        .all()
        .map(toSchedule),
    schedule: scheduleById,
    sweepSchedule,
    occurrencesOf: (scheduleId: string) =>
      db
        .query<OccurrenceRow, [string]>(
          `select o.id, o.schedule_id, o.scheduled_at, o.recorded_at, o.skipped,
             r.id as run_id, r.session_id, r.status, r.reason, r.interrupted_by
           from occurrences o left join runs r on r.occurrence_id = o.id
           where o.schedule_id = ? order by o.scheduled_at desc`,
        )
        .all(scheduleId)
        .map(toOccurrence),
    insertSchedule: (s: Omit<StoredSchedule, 'occurred'>) =>
      db
        .query(
          'insert into schedules (id, name, prompt, rule, max_lateness_ms, paused, since, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          s.id,
          s.name,
          s.prompt,
          JSON.stringify(s.rule),
          s.maxLatenessMs,
          s.paused ? 1 : 0,
          s.since,
          s.createdAt,
          s.updatedAt,
        ),
    updateSchedule: (s: Omit<StoredSchedule, 'occurred' | 'createdAt'>) =>
      db
        .query(
          'update schedules set name = ?, prompt = ?, rule = ?, max_lateness_ms = ?, paused = ?, since = ?, updated_at = ? where id = ?',
        )
        .run(
          s.name,
          s.prompt,
          JSON.stringify(s.rule),
          s.maxLatenessMs,
          s.paused ? 1 : 0,
          s.since,
          s.updatedAt,
          s.id,
        ),
    deleteSchedule: (id: string) => db.query('delete from schedules where id = ?').run(id),

    close: () => db.close(),
  }
}

export type KurumiDb = ReturnType<typeof openKurumiDb>
