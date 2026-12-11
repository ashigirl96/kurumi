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

import { kurumiDbPath } from '../home.ts'
import { type Decision, decide } from '../schedules/decision.ts'
import { migrate } from './migrations.ts'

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
  readonly agentId: string
  /** 属する Agent の名前 */
  readonly agent: string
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
  agent_id: string
  agent_name: string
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
  agentId: r.agent_id,
  agent: r.agent_name,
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
  select s.id, s.agent_id, a.name as agent_name, s.name, s.prompt, s.rule, s.max_lateness_ms, s.paused, s.since, s.created_at, s.updated_at,
    exists (select 1 from occurrences o where o.schedule_id = s.id) as occurred
  from schedules s join agents a on a.id = s.agent_id`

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
      .query<{ id: string; created_at: number; agent: string }, string[]>(
        `select s.id, s.created_at, a.name as agent from sessions s join agents a on a.id = s.agent_id ${clause}`,
      )
      .all(...params)
      .map((s): StoredSession => ({ id: s.id, createdAt: s.created_at, agent: s.agent }))

  const acceptMessage = db.transaction(
    (m: {
      readonly sessionId: string
      /** 新しい Session を作るときの、その Session が属する Agent */
      readonly newSessionAgentId: string | undefined
      readonly id: string
      readonly text: string
      readonly now: number
      readonly runId?: string | undefined
    }) => {
      if (m.newSessionAgentId !== undefined)
        db.query('insert into sessions (id, created_at, agent_id) values (?, ?, ?)').run(
          m.sessionId,
          m.now,
          m.newSessionAgentId,
        )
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

  const agentDeleting = (agentId: string) =>
    db
      .query<{ deleting: number }, [string]>('select deleting from agents where id = ?')
      .get(agentId)?.deleting === 1

  const sweepSchedule = db.transaction(
    (
      scheduleId: string,
      now: number,
      ids: OccurrenceIds,
    ): { readonly schedule: StoredSchedule; readonly decision: Decision } | undefined => {
      const schedule = scheduleById(scheduleId)
      if (schedule === undefined) return undefined
      // 消している途中の Agent の Schedule は、Occurrence を記録せず、Run も始めない
      if (agentDeleting(schedule.agentId)) return undefined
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
        db.query(
          'insert into sessions (id, created_at, agent_id) select ?, ?, agent_id from schedules where id = ?',
        ).run(ids.sessionId, now, scheduleId)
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

    defaultAgentId: () =>
      db.query<{ agent_id: string }, []>('select agent_id from default_agent').get()!.agent_id,
    /** 削除を始めた Agent は名前では引けない。消えるまで同じ名前も使えないので、作る側は `agentRecord` で見る */
    agentIdOf: (name: string) =>
      db
        .query<{ id: string }, [string]>('select id from agents where name = ? and not deleting')
        .get(name)?.id,
    agentNameOf: (id: string) =>
      db.query<{ name: string }, [string]>('select name from agents where id = ?').get(id)?.name,
    agentRecord: (name: string) => {
      const row = db
        .query<{ id: string; deleting: number }, [string]>(
          'select id, deleting from agents where name = ?',
        )
        .get(name)
      return row === null ? undefined : { id: row.id, deleting: row.deleting === 1 }
    },
    isDeleting: agentDeleting,
    deletingAgentIds: () =>
      db
        .query<{ id: string }, []>('select id from agents where deleting order by rowid')
        .all()
        .map((a) => a.id),
    agents: () =>
      db
        .query<{ id: string; name: string; created_at: number; is_default: number }, []>(
          `select a.id, a.name, a.created_at, a.id = d.agent_id as is_default
           from agents a, default_agent d where not a.deleting order by a.created_at, a.rowid`,
        )
        .all()
        .map((a) => ({
          id: a.id,
          name: a.name,
          createdAt: a.created_at,
          default: a.is_default === 1,
        })),
    insertAgent: (a: { readonly id: string; readonly name: string; readonly createdAt: number }) =>
      db
        .query('insert into agents (id, name, created_at) values (?, ?, ?)')
        .run(a.id, a.name, a.createdAt),
    /** Default Agent は印を付けない。断る確認と印を、呼び手が割り込まれない 1 つの同期の区間で行う */
    markAgentDeleting: (id: string) =>
      db
        .query(
          'update agents set deleting = 1 where id = ? and id <> (select agent_id from default_agent)',
        )
        .run(id).changes === 1,
    /** Session と Schedule（Occurrence と Run の記録も）を消してから、Agent の行を最後に消す。1 つのトランザクション */
    deleteAgent: db.transaction((id: string) => {
      db.query('delete from schedules where agent_id = ?').run(id)
      db.query('delete from sessions where agent_id = ?').run(id)
      db.query('delete from agents where id = ? and deleting = 1').run(id)
    }),
    sessionIdsOfAgent: (agentId: string) =>
      db
        .query<{ id: string }, [string]>('select id from sessions where agent_id = ?')
        .all(agentId)
        .map((s) => s.id),
    setDefaultAgent: (id: string) => db.query('update default_agent set agent_id = ?').run(id),
    agentOfSession: (sessionId: string) =>
      db
        .query<{ agent_id: string }, [string]>('select agent_id from sessions where id = ?')
        .get(sessionId)?.agent_id,

    sessions: (agentId?: string) =>
      agentId === undefined
        ? sessions('order by s.created_at desc, s.rowid')
        : sessions('where s.agent_id = ? order by s.created_at desc, s.rowid', agentId),
    session: (id: string) => sessions('where s.id = ?', id)[0],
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
    insertSchedule: (s: Omit<StoredSchedule, 'occurred' | 'agent'>) =>
      db
        .query(
          'insert into schedules (id, name, prompt, rule, max_lateness_ms, paused, since, created_at, updated_at, agent_id) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
          s.agentId,
        ),
    updateSchedule: (s: Omit<StoredSchedule, 'occurred' | 'createdAt' | 'agentId' | 'agent'>) =>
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
