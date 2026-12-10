import { Schema } from 'effect'
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from 'effect/http-api'

const Attachment = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('header'), header: Schema.String, prefix: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('basic'), username: Schema.String }),
])

const Destination = Schema.Struct({ host: Schema.String, port: Schema.Number, attach: Attachment })

export const Connection = Schema.Struct({
  name: Schema.String,
  destinations: Schema.Array(Destination),
  /** 有効な Connection だけを、すべての Run が使う */
  enabled: Schema.Boolean,
  /** Plugin が有効なときだけ、Run に Plugin の Action が渡る。Connection の認可は変わらない */
  plugin: Schema.optional(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })),
})
export type Connection = typeof Connection.Type

export const Template = Schema.Struct({
  name: Schema.String,
  destinations: Schema.Array(Destination),
  secretPrefix: Schema.String,
  plugin: Schema.optional(Schema.String),
})
export type Template = typeof Template.Type

export const Action = Schema.Struct({
  plugin: Schema.String,
  action: Schema.String,
  access: Schema.Literals(['read', 'write']),
  description: Schema.String,
})
export type Action = typeof Action.Type

const GatewayEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('refused'),
    status: Schema.Literals([400, 403, 407]),
    host: Schema.optional(Schema.String),
    port: Schema.optional(Schema.Number),
    reason: Schema.optional(Schema.Literals(['denied-host', 'internal-address'])),
  }),
  Schema.Struct({ kind: Schema.Literal('tunneled'), host: Schema.String, port: Schema.Number }),
  Schema.Struct({
    kind: Schema.Literals(['sent', 'failed']),
    connection: Schema.optional(Schema.String),
    host: Schema.String,
    port: Schema.Number,
    method: Schema.String,
    path: Schema.String,
    status: Schema.optional(Schema.Number),
  }),
])

export const RunStatus = Schema.Union([
  Schema.TaggedStruct('running', {}),
  Schema.TaggedStruct('succeeded', {}),
  Schema.TaggedStruct('failed', { reason: Schema.String }),
  Schema.TaggedStruct('interrupted', { by: Schema.Literals(['user', 'host']) }),
])
export type RunStatus = typeof RunStatus.Type

export const ToolCall = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  input: Schema.Record(Schema.String, Schema.String),
  startedAt: Schema.Number,
  result: Schema.optional(
    Schema.Struct({ isError: Schema.Boolean, output: Schema.String, finishedAt: Schema.Number }),
  ),
})
export type ToolCall = typeof ToolCall.Type

export const toolCallLimits = { callsPerRun: 200, charactersPerText: 4_000 } as const

/** 成功した Run の中にも失敗の Reply がある */
export const Reply = Schema.TaggedStruct('reply', {
  id: Schema.String,
  runId: Schema.String,
  createdAt: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  text: Schema.String,
  /** 答えた Request。どれもこの Reply より前に記録されている */
  requestIds: Schema.Array(Schema.String),
})
export type Reply = typeof Reply.Type

/** Agent が Run の中で利用者に向けて出す途中の発言。どの Request にも答えない */
export const Remark = Schema.TaggedStruct('remark', {
  id: Schema.String,
  runId: Schema.String,
  createdAt: Schema.Number,
  text: Schema.String,
})
export type Remark = typeof Remark.Type

/** Claude Code が自分で始めたやり取りや、準備の失敗・異常終了の空の結果は、Run に渡したどの Request にも当たらない */
export const UnansweredResult = Schema.Struct({
  createdAt: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  text: Schema.String,
})
export type UnansweredResult = typeof UnansweredResult.Type

export const Run = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  startedAt: Schema.Number,
  finishedAt: Schema.optional(Schema.Number),
  status: RunStatus,
  /** Occurrence の Run のとき、その Occurrence と Schedule。Schedule を消すと Occurrence も消え、この欄も無くなる */
  occurrence: Schema.optional(Schema.Struct({ id: Schema.String, scheduleId: Schema.String })),
  /** 作った順 */
  replies: Schema.Array(Reply),
  /** 記録した順 */
  remarks: Schema.Array(Remark),
  /** 答えた Request の無い処理の結果。作った順 */
  results: Schema.Array(UnansweredResult),
  events: Schema.Array(GatewayEvent),
  toolCalls: Schema.Array(ToolCall),
})
export type Run = typeof Run.Type

export const RequestStatus = Schema.Union([
  /** `scheduled` は、その Session に動いている Run があるか、その Run が終わったら次の Run を始める要求が立っているか */
  Schema.TaggedStruct('pending', { scheduled: Schema.Boolean }),
  /** Agent が読んだとは限らない */
  Schema.TaggedStruct('delivered', { runId: Schema.String }),
  Schema.TaggedStruct('answered', { runId: Schema.String, replyId: Schema.String }),
  /** Agent が読んだかもしれないので、渡し直さない */
  Schema.TaggedStruct('unanswered', { runId: Schema.String }),
])
export type RequestStatus = typeof RequestStatus.Type

/** Request の送り手。Schedule の欄は書いた時点の値で、Schedule を消しても残る */
const RequestOrigin = Schema.Union([
  Schema.TaggedStruct('user', {}),
  Schema.TaggedStruct('schedule', {
    scheduleId: Schema.String,
    scheduleName: Schema.String,
    scheduledAt: Schema.Number,
    occurrenceId: Schema.String,
    /** その Schedule をもう消したか */
    scheduleRemoved: Schema.Boolean,
  }),
])

export const Request = Schema.TaggedStruct('request', {
  id: Schema.String,
  sessionId: Schema.String,
  origin: RequestOrigin,
  text: Schema.String,
  receivedAt: Schema.Number,
  status: RequestStatus,
  reply: Schema.optional(Reply),
})
export type Request = typeof Request.Type

export const Message = Schema.Union([Request, Reply, Remark])
export type Message = typeof Message.Type

export const Session = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.Number,
  runningRunId: Schema.optional(Schema.String),
})
export type Session = typeof Session.Type

export const SessionDetail = Schema.Struct({
  session: Session,
  /** 記録した順 */
  messages: Schema.Array(Message),
  /** 新しい順 */
  runs: Schema.Array(Run),
  /** 前の Run の Agent のコンテナが残っているか。Docker に問い合わせられないときも true */
  staleSandbox: Schema.Boolean,
})
export type SessionDetail = typeof SessionDetail.Type

export const ScheduleRule = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('once'), at: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('cron'),
    expression: Schema.String,
    timeZone: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal('every'),
    every: Schema.Union([
      Schema.Struct({ days: Schema.Number }),
      Schema.Struct({ weeks: Schema.Number }),
    ]),
    at: Schema.String,
    anchor: Schema.String,
    weekdays: Schema.optional(Schema.Array(Schema.Number)),
    timeZone: Schema.String,
  }),
])
export type ScheduleRule = typeof ScheduleRule.Type

const timeZoneInput = Schema.optional(
  Schema.String.annotate({
    description: "IANA time zone, e.g. 'Asia/Tokyo'. Defaults to the Host's time zone.",
  }),
)

export const ScheduleRuleInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('once'),
    at: Schema.String.annotate({
      description: "ISO 8601 date and time with an offset, e.g. '2026-12-24T09:00:00+09:00'.",
    }),
  }).annotate({ description: 'Fires one time.' }),
  Schema.Struct({
    kind: Schema.Literal('cron'),
    expression: Schema.String.annotate({
      description: "Five fields, e.g. '0 9 * * 1-5'. `L`, `#` and `W` are supported.",
    }),
    timeZone: timeZoneInput,
  }).annotate({ description: 'Fires by a cron expression.' }),
  Schema.Struct({
    kind: Schema.Literal('every'),
    every: Schema.Struct({
      days: Schema.optional(Schema.Finite),
      weeks: Schema.optional(Schema.Finite),
    }).annotate({ description: 'Either `{ "days": N }` or `{ "weeks": N }`.' }),
    at: Schema.String.annotate({ description: "Time of day, 'HH:MM'." }),
    anchor: Schema.String.annotate({
      description: "Date 'YYYY-MM-DD' the counting of days or weeks starts from.",
    }),
    weekdays: Schema.optional(
      Schema.Array(Schema.Finite).annotate({
        description: 'Days of the week to fire on, where 0 is Sunday.',
      }),
    ),
    timeZone: timeZoneInput,
  }).annotate({ description: 'Fires every N days or weeks, counted from `anchor`.' }),
])
export type ScheduleRuleInput = typeof ScheduleRuleInput.Type

export const Schedule = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  prompt: Schema.String,
  rule: ScheduleRule,
  maxLatenessMs: Schema.Number,
  /** 一時停止は利用者が決める。終了は、一度限りの日時が登録・再開より前か、Occurrence が記録されたとき */
  status: Schema.Literals(['active', 'paused', 'ended']),
  /** 有効なときだけ、今より後の予定の時刻を 3 件まで */
  next: Schema.Array(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})
export type Schedule = typeof Schedule.Type

/** 1 つの予定の時刻を処理した結果。Run を始めたか、理由を付けて見送ったかのどちらか */
export const Occurrence = Schema.Struct({
  id: Schema.String,
  scheduleId: Schema.String,
  scheduledAt: Schema.Number,
  recordedAt: Schema.Number,
  outcome: Schema.Union([
    /** 依頼の文は、Run の Session の Schedule の Request が持つ */
    Schema.TaggedStruct('started', {
      /** その Session を消すと、Run も無くなる */
      run: Schema.optional(
        Schema.Struct({ id: Schema.String, sessionId: Schema.String, status: RunStatus }),
      ),
    }),
    /** `late` は遅れの上限を過ぎた、`previousRunning` は同じ Schedule の前の Occurrence の Run がまだ動いている */
    Schema.TaggedStruct('skipped', { reason: Schema.Literals(['late', 'previousRunning']) }),
  ]),
})
export type Occurrence = typeof Occurrence.Type

export const ScheduleDetail = Schema.Struct({
  schedule: Schedule,
  /** 予定の時刻の新しい順 */
  occurrences: Schema.Array(Occurrence),
})
export type ScheduleDetail = typeof ScheduleDetail.Type

/** 時刻帯の壁時計で書いた ISO の日時。`Intl` が読めない時刻帯は RangeError */
export const formatInZone = (ms: number, timeZone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'longOffset',
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  )
  const offset = (parts['timeZoneName'] ?? 'GMT').replace('GMT', '') || '+00:00'
  return `${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}:${parts['second']}${offset}`
}

export const formatScheduleTime = (rule: ScheduleRule, ms: number) =>
  formatInZone(ms, rule.kind === 'once' ? 'UTC' : rule.timeZone)

const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export const describeRule = (rule: ScheduleRule) => {
  if (rule.kind === 'once') return `once at ${rule.at}`
  if (rule.kind === 'cron') return `cron ${rule.expression} (${rule.timeZone})`
  const step = 'days' in rule.every ? `${rule.every.days} days` : `${rule.every.weeks} weeks`
  const on =
    rule.weekdays === undefined ? '' : ` on ${rule.weekdays.map((d) => weekdayNames[d]).join(',')}`
  return `every ${step}${on} at ${rule.at} from ${rule.anchor} (${rule.timeZone})`
}

export const HostStatus = Schema.Struct({
  startedAt: Schema.Number,
  home: Schema.String,
  pid: Schema.Number,
  runningRuns: Schema.Number,
  /** 動いている Run に当たらない Agent Sandbox の数。Docker に問い合わせられないときは unknown */
  leftoverSandboxes: Schema.Union([Schema.Number, Schema.Literal('unknown')]),
})
export type HostStatus = typeof HostStatus.Type

export class ConnectionRejected extends Schema.TaggedError<ConnectionRejected>()(
  'ConnectionRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class ConnectionNotFound extends Schema.TaggedError<ConnectionNotFound>()(
  'ConnectionNotFound',
  { name: Schema.String },
  { httpApiStatus: 404 },
) {}

export class MessageRejected extends Schema.TaggedError<MessageRejected>()(
  'MessageRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class MessageNotFound extends Schema.TaggedError<MessageNotFound>()(
  'MessageNotFound',
  { id: Schema.String },
  { httpApiStatus: 404 },
) {}

export class RunNotFound extends Schema.TaggedError<RunNotFound>()(
  'RunNotFound',
  { id: Schema.String },
  { httpApiStatus: 404 },
) {}

export class ScheduleRejected extends Schema.TaggedError<ScheduleRejected>()(
  'ScheduleRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class ScheduleNotFound extends Schema.TaggedError<ScheduleNotFound>()(
  'ScheduleNotFound',
  { id: Schema.String },
  { httpApiStatus: 404 },
) {}

export class ActionsUnavailable extends Schema.TaggedError<ActionsUnavailable>()(
  'ActionsUnavailable',
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  'SessionNotFound',
  { id: Schema.String },
  { httpApiStatus: 404 },
) {}

export class SessionBusy extends Schema.TaggedError<SessionBusy>()(
  'SessionBusy',
  {
    id: Schema.String,
    reason: Schema.Union([
      Schema.TaggedStruct('running', { runId: Schema.String }),
      Schema.TaggedStruct('removing', {}),
      /** 古い Agent Sandbox の停止を確かめられない */
      Schema.TaggedStruct('staleSandbox', {}),
    ]),
  },
  { httpApiStatus: 409 },
) {}

/** CLI と Web が利用者に見せる、断った理由の文 */
export const sessionBusyMessage = ({ id, reason }: SessionBusy) =>
  `session ${id} is busy: ${
    reason._tag === 'running'
      ? `run ${reason.runId} is running`
      : {
          removing: 'it is being removed',
          staleSandbox:
            'the old agent sandbox is not confirmed gone; try again once its container is removed',
        }[reason._tag]
  }`

class HostGroup extends HttpApiGroup.make('host', { topLevel: true }).add(
  HttpApiEndpoint.get('status', '/status', { success: HostStatus }),
) {}

class ConnectionsGroup extends HttpApiGroup.make('connections').add(
  HttpApiEndpoint.get('list', '/connections', { success: Schema.Array(Connection) }),
  HttpApiEndpoint.get('templates', '/templates', { success: Schema.Array(Template) }),
  HttpApiEndpoint.post('add', '/connections', {
    payload: Schema.Struct({
      template: Schema.String,
      name: Schema.optional(Schema.String),
      secret: Schema.String,
    }),
    success: Connection.pipe(HttpApiSchema.status(201)),
    error: ConnectionRejected,
  }),
  HttpApiEndpoint.put('setEnabled', '/connections/:name/enabled', {
    params: { name: Schema.String },
    payload: Schema.Struct({ enabled: Schema.Boolean }),
    success: Connection,
    error: ConnectionNotFound,
  }),
  HttpApiEndpoint.put('setPluginEnabled', '/connections/:name/plugin/enabled', {
    params: { name: Schema.String },
    payload: Schema.Struct({ enabled: Schema.Boolean }),
    success: Connection,
    error: [ConnectionNotFound, ConnectionRejected],
  }),
  HttpApiEndpoint.delete('remove', '/connections/:name', {
    params: { name: Schema.String },
    error: ConnectionNotFound,
  }),
) {}

class ActionsGroup extends HttpApiGroup.make('actions').add(
  HttpApiEndpoint.get('list', '/actions', {
    success: Schema.Array(Action),
    error: ActionsUnavailable,
  }),
) {}

class RunsGroup extends HttpApiGroup.make('runs').add(
  HttpApiEndpoint.get('list', '/runs', { success: Schema.Array(Run) }),
  HttpApiEndpoint.get('get', '/runs/:id', {
    params: { id: Schema.String },
    success: Run,
    error: RunNotFound,
  }),
  /** 終わった Run には何もせず、今の Run を返す */
  HttpApiEndpoint.post('cancel', '/runs/:id/cancel', {
    params: { id: Schema.String },
    success: Run,
    error: RunNotFound,
  }),
) {}

class MessagesGroup extends HttpApiGroup.make('messages').add(
  /** 保存してから受け付けたと返す。Run が動いていなければ、待ちの Message を処理する Run を始める */
  // 古い CLI や Web が送った欄を黙って捨てると、意図しない新しい Session に Message が入る
  HttpApiEndpoint.post('send', '/messages', {
    payload: Schema.Struct({
      text: Schema.NonEmptyString,
      /** 省くと新しい Session ができる */
      sessionId: Schema.optional(Schema.String),
    }),
    success: Request.pipe(HttpApiSchema.status(202)),
    error: [MessageRejected, SessionNotFound, SessionBusy],
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  /** Request だけを返す */
  HttpApiEndpoint.get('get', '/messages/:id', {
    params: { id: Schema.String },
    success: Request,
    error: MessageNotFound,
  }),
) {}

class SessionsGroup extends HttpApiGroup.make('sessions').add(
  HttpApiEndpoint.get('list', '/sessions', { success: Schema.Array(Session) }),
  HttpApiEndpoint.get('get', '/sessions/:id', {
    params: { id: Schema.String },
    success: SessionDetail,
    error: SessionNotFound,
  }),
  /** 会話記録と Run の記録を消す。作業ファイルは残る */
  HttpApiEndpoint.delete('remove', '/sessions/:id', {
    params: { id: Schema.String },
    error: [SessionNotFound, SessionBusy],
  }),
) {}

const maxLatenessMs = Schema.Finite.annotate({
  description:
    'How late (ms) a time may still start. Defaults to 24 hours for `once` and 1 hour otherwise.',
})

const schedulePrompt = Schema.NonEmptyString.annotate({
  description: 'All the new Run sees. It has none of this conversation, so make it self-contained.',
})

export class SchedulesGroup extends HttpApiGroup.make('schedules').add(
  HttpApiEndpoint.get('list', '/schedules', { success: Schema.Array(Schedule) }).annotate(
    OpenApi.Description,
    'List all Schedules.',
  ),
  HttpApiEndpoint.post('add', '/schedules', {
    payload: Schema.Struct({
      name: Schema.NonEmptyString,
      prompt: schedulePrompt,
      rule: ScheduleRuleInput,
      maxLatenessMs: Schema.optional(maxLatenessMs),
    }),
    success: Schedule.pipe(HttpApiSchema.status(201)),
    error: ScheduleRejected,
  })
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' })
    .annotate(
      OpenApi.Description,
      'Create a Schedule that starts a new Session at the times its rule gives. A rule that is invalid, never fires or is in the past is refused with the reason; read `next` in the answer to check the times.',
    ),
  HttpApiEndpoint.get('get', '/schedules/:id', {
    params: { id: Schema.String },
    success: ScheduleDetail,
    error: ScheduleNotFound,
  }).annotate(OpenApi.Description, 'Get one Schedule and its occurrences.'),
  HttpApiEndpoint.patch('set', '/schedules/:id', {
    params: { id: Schema.String },
    payload: Schema.Struct({
      name: Schema.optional(Schema.NonEmptyString),
      prompt: Schema.optional(schedulePrompt),
      rule: Schema.optional(ScheduleRuleInput),
      maxLatenessMs: Schema.optional(maxLatenessMs),
    }),
    success: Schedule,
    error: [ScheduleRejected, ScheduleNotFound],
  })
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' })
    .annotate(
      OpenApi.Description,
      'Change any of name, prompt, rule and maxLatenessMs. A changed rule skips the times before the change.',
    ),
  HttpApiEndpoint.post('pause', '/schedules/:id/pause', {
    params: { id: Schema.String },
    success: Schedule,
    error: ScheduleNotFound,
  }).annotate(OpenApi.Description, 'Pause a Schedule. Does nothing to a paused one.'),
  HttpApiEndpoint.post('resume', '/schedules/:id/resume', {
    params: { id: Schema.String },
    success: Schedule,
    error: ScheduleNotFound,
  }).annotate(
    OpenApi.Description,
    'Resume a paused Schedule. Times before the resume are skipped. Does nothing to one that is not paused.',
  ),
  HttpApiEndpoint.delete('remove', '/schedules/:id', {
    params: { id: Schema.String },
    error: ScheduleNotFound,
  }).annotate(OpenApi.Description, 'Delete a Schedule and its occurrences.'),
) {}

/** Host・CLI・Web の中継が共に使う Kurumi Home の場所 */
export const kurumiHome = (env: Record<string, string | undefined>, userHome: string) => {
  const home = env['KURUMI_HOME'] ?? `${userHome}/.kurumi`
  // docker run -v は相対パスを名前付きボリュームと読む
  return home.startsWith('/') ? home : `${process.cwd()}/${home}`
}

/** Web のページが入場のトークンを付けるヘッダー。Web のサーバーが確かめ、Host へは流さない */
export const webTokenHeader = 'x-kurumi-web-token'

/** Host が起動のたびに書く、Host API の資格情報のファイル（0600）。CLI と Web の中継がここから読む */
export const hostTokenPath = (home: string) => `${home}/host-token`

export class HostApi extends HttpApi.make('kurumi-host')
  .add(HostGroup)
  .add(ConnectionsGroup)
  .add(ActionsGroup)
  .add(RunsGroup)
  .add(MessagesGroup)
  .add(SessionsGroup)
  .add(SchedulesGroup)
  .prefix('/api') {}
