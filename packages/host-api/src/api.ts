import { Schema } from 'effect'
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api'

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
  plugin: Schema.optional(Schema.String),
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

/** Agent が 1 つ以上の Message に答えた 1 つの応答。成功した Run の中にも失敗の Reply がある */
export const Reply = Schema.Struct({
  /** Kurumi Home で作った順に増える番号の文字列 */
  id: Schema.String,
  runId: Schema.String,
  createdAt: Schema.Number,
  ok: Schema.Boolean,
  /** 失敗の種類。SDK の result の subtype か、`is_error` のときの API のエラーの種類 */
  error: Schema.optional(Schema.String),
  text: Schema.String,
  /** この Reply が答えた Message */
  messageIds: Schema.Array(Schema.String),
})
export type Reply = typeof Reply.Type

export const Run = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  startedAt: Schema.Number,
  finishedAt: Schema.optional(Schema.Number),
  status: RunStatus,
  /** 作った順 */
  replies: Schema.Array(Reply),
  events: Schema.Array(GatewayEvent),
  toolCalls: Schema.Array(ToolCall),
})
export type Run = typeof Run.Type

export const MessageStatus = Schema.Union([
  /** どの Run にも渡していない。`scheduled` は、その Session に動いている Run があるか、その Run が終わったら次の Run を始める要求が立っているか */
  Schema.TaggedStruct('pending', { scheduled: Schema.Boolean }),
  /** 動いている Run に渡した。Agent が読んだとは限らない */
  Schema.TaggedStruct('delivered', { runId: Schema.String }),
  Schema.TaggedStruct('answered', { runId: Schema.String, replyId: Schema.String }),
  /** 渡した Run が Reply を出さずに終わった。Agent が読んだかもしれないので、渡し直さない */
  Schema.TaggedStruct('unanswered', { runId: Schema.String }),
])
export type MessageStatus = typeof MessageStatus.Type

export const Message = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  text: Schema.String,
  receivedAt: Schema.Number,
  status: MessageStatus,
  /** 返事済みのときの、答えた Reply */
  reply: Schema.optional(Reply),
})
export type Message = typeof Message.Type

export const Session = Schema.Struct({
  id: Schema.String,
  /** 最初の Message を受け付けた時刻 */
  createdAt: Schema.Number,
  runningRunId: Schema.optional(Schema.String),
})
export type Session = typeof Session.Type

export const SessionDetail = Schema.Struct({
  session: Session,
  /** 受け付けた順 */
  messages: Schema.Array(Message),
  /** 作った順 */
  replies: Schema.Array(Reply),
  /** 新しい順 */
  runs: Schema.Array(Run),
  /** 前の Run の Agent のコンテナが残っているか。Docker に問い合わせられないときも true */
  staleSandbox: Schema.Boolean,
})
export type SessionDetail = typeof SessionDetail.Type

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

/** 設定の誤りで、Message を保存せずに断った */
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
    success: Message.pipe(HttpApiSchema.status(202)),
    error: [MessageRejected, SessionNotFound, SessionBusy],
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  HttpApiEndpoint.get('get', '/messages/:id', {
    params: { id: Schema.String },
    success: Message,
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
  .prefix('/api') {}
