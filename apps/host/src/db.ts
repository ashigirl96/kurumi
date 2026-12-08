import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import type {
  Message,
  MessageStatus,
  Occurrence,
  Reply,
  Run,
  RunStatus,
  ScheduleRule,
  Session,
  SessionDetail,
} from '@kurumi/host-api'

import { type LegacyRun, readLegacyRuns } from './import-json.ts'
import { type Decision, decide } from './scheduler.ts'

type StoredSession = Omit<Session, 'runningRunId'>

/** Occurrence の記録と同じトランザクションで作る行の ID */
export type OccurrenceIds = {
  readonly occurrenceId: string
  readonly sessionId: string
  readonly runId: string
}

type Detail = Pick<Run, 'events' | 'toolCalls'>

/** 処理中と待ちは Host のメモリから導くので、記録に残る返事済みと返事なしだけを持つ */
export type StoredMessage = Omit<Message, 'status'> & {
  readonly outcome?: Extract<MessageStatus, { readonly _tag: 'answered' | 'unanswered' }>
}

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
  prompt: string | null
  skipped: 'late' | 'previousRunning' | null
  run_id: string | null
  session_id: string | null
  status: RunStatus['_tag'] | null
  reason: string | null
  interrupted_by: 'user' | 'host' | null
}

type ReplyRow = {
  seq: number
  run_id: string
  created_at: number
  ok: number
  error: string | null
  text: string
  message_ids: string
}

type MessageRow = {
  id: string
  session_id: string
  text: string
  received_at: number
  outcome: 'answered' | 'read' | null
  run_id: string | null
  reply_seq: number | null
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
const toRun = (r: RunRow, replies: readonly Reply[]): Run => {
  const detail: Detail = JSON.parse(r.detail)
  return {
    id: r.id,
    sessionId: r.session_id,
    startedAt: r.started_at,
    ...(r.finished_at === null ? {} : { finishedAt: r.finished_at }),
    status: statusOf(r),
    replies,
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
          prompt: r.prompt!,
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

const withReplies = (rows: readonly RunRow[], all: readonly Reply[]) => {
  const byRun = Map.groupBy(all, (r) => r.runId)
  return rows.map((r) => toRun(r, byRun.get(r.id) ?? []))
}

const toReply = (r: ReplyRow): Reply => ({
  id: String(r.seq),
  runId: r.run_id,
  createdAt: r.created_at,
  ok: r.ok === 1,
  ...(r.error === null ? {} : { error: r.error }),
  text: r.text,
  messageIds: JSON.parse(r.message_ids),
})

const toMessage = (m: MessageRow, reply: Reply | undefined): StoredMessage => ({
  id: m.id,
  sessionId: m.session_id,
  text: m.text,
  receivedAt: m.received_at,
  ...(reply === undefined ? {} : { reply }),
  ...(m.outcome === 'answered'
    ? { outcome: { _tag: 'answered', runId: m.run_id!, replyId: String(m.reply_seq) } }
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

const replySelect = `
  select r.seq, r.run_id, r.created_at, r.ok, r.error, r.text,
    (select json_group_array(id) from (select id from messages where reply_seq = r.seq order by seq)) as message_ids
  from replies r`

const messageSelect = `
  select m.id, m.session_id, m.text, m.received_at, m.outcome, m.run_id, m.reply_seq
  from messages m`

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
  // Occurrence の Run を、始めた Occurrence に結ぶ唯一の場所。Occurrence を消しても Run は残る
  (db) =>
    db.run(`
      alter table runs add column occurrence_id text references occurrences(id) on delete set null;
      create index runs_by_occurrence on runs (occurrence_id);`),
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

  const replies = (where: string, ...params: string[]) =>
    db
      .query<ReplyRow, string[]>(`${replySelect} ${where} order by r.seq`)
      .all(...params)
      .map(toReply)

  const runRows = (where: string, ...params: string[]) =>
    db.query<RunRow, string[]>(`${runSelect} ${where} order by r.seq desc`).all(...params)

  const messageRows = (where: string, ...params: string[]) =>
    db.query<MessageRow, string[]>(`${messageSelect} ${where} order by m.seq`).all(...params)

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
      db.query('insert into messages (id, session_id, text, received_at) values (?, ?, ?, ?)').run(
        m.id,
        m.sessionId,
        m.text,
        m.now,
      )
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

  const recordReply = db.transaction(
    (r: {
      readonly runId: string
      readonly createdAt: number
      readonly ok: boolean
      readonly error: string | undefined
      readonly text: string
      readonly answered: readonly string[]
    }) => {
      const { seq } = db
        .query<{ seq: number }, [string, number, number, string | null, string]>(
          'insert into replies (run_id, created_at, ok, error, text) values (?, ?, ?, ?, ?) returning seq',
        )
        .get(r.runId, r.createdAt, r.ok ? 1 : 0, r.error ?? null, r.text)!
      db.query(
        `update messages set outcome = 'answered', run_id = ?1, reply_seq = ?2
         where outcome is null
           and session_id = (select session_id from runs where id = ?1)
           and id in (select value from json_each(?3))`,
      ).run(r.runId, seq, JSON.stringify(r.answered))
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
           and id not in (select value from json_each(?2))`,
      ).run(f.runId, JSON.stringify([...f.unread]))
    },
  )

  const interruptRunning = db.transaction((unread: ReadonlySet<string>) => {
    db.query(
      `update messages set outcome = 'read',
         run_id = (select r.id from runs r, json_each(r.sent) j where r.status = 'running' and j.value = messages.id)
       where outcome is null
         and exists (select 1 from runs r, json_each(r.sent) j where r.status = 'running' and j.value = messages.id)
         and id not in (select value from json_each(?))`,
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

  /** 読み、決め、書くまでを 1 つのトランザクションで行う。Run を始めるときは Session と実行中の Run の行も同じトランザクションに書く */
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
          'insert into occurrences (id, schedule_id, scheduled_at, recorded_at, prompt) values (?, ?, ?, ?, ?)',
        ).run(ids.occurrenceId, scheduleId, decision.scheduledAt, now, schedule.prompt)
        db.query(
          "insert into runs (id, session_id, started_at, status, detail, sent, occurrence_id) values (?, ?, ?, 'running', ?, '[]', ?)",
        ).run(ids.runId, ids.sessionId, now, JSON.stringify(emptyDetail), ids.occurrenceId)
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
    runs: () => withReplies(runRows(''), replies('')),
    runsOfSession: (sessionId: string) =>
      withReplies(
        runRows('where r.session_id = ?', sessionId),
        replies('where r.run_id in (select id from runs where session_id = ?)', sessionId),
      ),
    run: (id: string) =>
      withReplies(runRows('where r.id = ?', id), replies('where r.run_id = ?', id))[0],

    messagesOfSession: (sessionId: string) => {
      const all = replies('where r.run_id in (select id from runs where session_id = ?)', sessionId)
      const bySeq = new Map(all.map((r) => [r.id, r]))
      return messageRows('where m.session_id = ?', sessionId).map((m) =>
        toMessage(m, m.reply_seq === null ? undefined : bySeq.get(String(m.reply_seq))),
      )
    },
    message: (id: string) => {
      const m = messageRows('where m.id = ?', id)[0]
      if (m === undefined) return undefined
      return toMessage(
        m,
        m.reply_seq === null ? undefined : replies('where r.seq = ?', String(m.reply_seq))[0],
      )
    },
    repliesOfSession: (sessionId: string) =>
      replies('where r.run_id in (select id from runs where session_id = ?)', sessionId),
    pendingMessages: (sessionId: string) =>
      db
        .query<{ id: string; text: string }, [string]>(
          'select id, text from messages where session_id = ? and outcome is null order by seq',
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
    beginRun,
    recordReply,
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
    /** 予定の時刻の新しい順 */
    occurrencesOf: (scheduleId: string) =>
      db
        .query<OccurrenceRow, [string]>(
          `select o.id, o.schedule_id, o.scheduled_at, o.recorded_at, o.prompt, o.skipped,
             r.id as run_id, r.session_id, r.status, r.reason, r.interrupted_by
           from occurrences o left join runs r on r.occurrence_id = o.id
           where o.schedule_id = ? order by o.scheduled_at desc`,
        )
        .all(scheduleId)
        .map(toOccurrence),
    occurrenceOfSession: (sessionId: string): SessionDetail['occurrence'] => {
      const row = db
        .query<{ id: string; schedule_id: string; scheduled_at: number; prompt: string }, [string]>(
          `select o.id, o.schedule_id, o.scheduled_at, o.prompt
           from runs r join occurrences o on o.id = r.occurrence_id where r.session_id = ? limit 1`,
        )
        .get(sessionId)
      return row === null
        ? undefined
        : {
            id: row.id,
            scheduleId: row.schedule_id,
            scheduledAt: row.scheduled_at,
            prompt: row.prompt,
          }
    },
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
