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
  Schema.TaggedStruct('succeeded', { result: Schema.String }),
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

/** 正本は反映した後もこの上限を超えない */
export const userInstructionsLimits = {
  fileBytes: 256 * 1024,
  files: 200,
  totalBytes: 4 * 1024 * 1024,
  /** パスの区切りの数。`skills/a/b/c/d/e/SKILL.md` が 6 */
  depth: 6,
} as const

/** Run の間に Agent Sandbox で起きた変更の 1 件 */
export const UserInstructionsChange = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(['added', 'modified', 'removed']),
  /** conflict は、Run の始めの後に正本がほかで変わっていたこと */
  result: Schema.Literals(['applied', 'conflict', 'rejected']),
  reason: Schema.optional(Schema.String),
})
export type UserInstructionsChange = typeof UserInstructionsChange.Type

export const UserInstructionsReflection = Schema.Union([
  Schema.TaggedStruct('reflected', { changes: Schema.Array(UserInstructionsChange) }),
  /** 何も反映しなかった。sandboxNotRemoved は、Agent Sandbox の削除を確かめられなかったこと */
  Schema.TaggedStruct('notReflected', {
    reason: Schema.Literals(['sandboxNotRemoved', 'tooManyFiles', 'tooLarge']),
  }),
])
export type UserInstructionsReflection = typeof UserInstructionsReflection.Type

export const Run = Schema.Struct({
  id: Schema.String,
  prompt: Schema.String,
  connectionNames: Schema.Array(Schema.String),
  plugins: Schema.Array(Schema.String),
  workspaceId: Schema.String,
  sessionId: Schema.String,
  startedAt: Schema.Number,
  finishedAt: Schema.optional(Schema.Number),
  status: RunStatus,
  events: Schema.Array(GatewayEvent),
  toolCalls: Schema.Array(ToolCall),
  /** 走っている Run、User Instructions を写す前に止まった Run、Host が落ちた Run には無い */
  userInstructions: Schema.optional(UserInstructionsReflection),
})
export type Run = typeof Run.Type

/** Kurumi Instructions のファイル。パスは `CLAUDE.md` か `skills/<名前>/...` */
export const InstructionFile = Schema.Struct({ path: Schema.String, content: Schema.String })
export type InstructionFile = typeof InstructionFile.Type

export const UserInstructionsEntry = Schema.Struct({
  path: Schema.String,
  /** 書くと消すに渡す、中身の hash */
  hash: Schema.String,
  size: Schema.Number,
})
export type UserInstructionsEntry = typeof UserInstructionsEntry.Type

export const UserInstructionsFile = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
  hash: Schema.String,
})
export type UserInstructionsFile = typeof UserInstructionsFile.Type

export const Workspace = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.Number,
  sessionId: Schema.String,
  /** /work に mount する作業ファイルの置き場所 */
  files: Schema.String,
  runningRunId: Schema.optional(Schema.String),
})
export type Workspace = typeof Workspace.Type

export const WorkspaceDetail = Schema.Struct({
  workspace: Workspace,
  /** 新しい順。Session ごとにまとめるのは見せる側 */
  runs: Schema.Array(Run),
  /** 前の Run の Agent のコンテナが残っているか。Docker に問い合わせられないときも true */
  staleSandbox: Schema.Boolean,
})
export type WorkspaceDetail = typeof WorkspaceDetail.Type

export const HostStatus = Schema.Struct({
  startedAt: Schema.Number,
  home: Schema.String,
  pid: Schema.Number,
  runningRuns: Schema.Number,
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

export class DeniedHostRejected extends Schema.TaggedError<DeniedHostRejected>()(
  'DeniedHostRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class RunRejected extends Schema.TaggedError<RunRejected>()(
  'RunRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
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

export class WorkspaceNotFound extends Schema.TaggedError<WorkspaceNotFound>()(
  'WorkspaceNotFound',
  { id: Schema.String },
  { httpApiStatus: 404 },
) {}

export class WorkspaceBusy extends Schema.TaggedError<WorkspaceBusy>()(
  'WorkspaceBusy',
  {
    id: Schema.String,
    reason: Schema.Union([
      Schema.TaggedStruct('running', { runId: Schema.String }),
      Schema.TaggedStruct('resetting', {}),
      Schema.TaggedStruct('removing', {}),
      /** 古い Agent Sandbox の停止を確かめられない */
      Schema.TaggedStruct('staleSandbox', {}),
    ]),
  },
  { httpApiStatus: 409 },
) {}

/** 読んだ後に正本が変わっていた。新しいファイルは、無いことを前提にする */
export class UserInstructionsConflict extends Schema.TaggedError<UserInstructionsConflict>()(
  'UserInstructionsConflict',
  { path: Schema.String },
  { httpApiStatus: 409 },
) {}

export class UserInstructionsRejected extends Schema.TaggedError<UserInstructionsRejected>()(
  'UserInstructionsRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class UserInstructionNotFound extends Schema.TaggedError<UserInstructionNotFound>()(
  'UserInstructionNotFound',
  { path: Schema.String },
  { httpApiStatus: 404 },
) {}

/** CLI と Web が利用者に見せる、断った理由の文 */
export const workspaceBusyMessage = ({ id, reason }: WorkspaceBusy) =>
  `workspace ${id} is busy: ${
    reason._tag === 'running'
      ? `run ${reason.runId} is running`
      : {
          resetting: 'it is being reset',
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
  HttpApiEndpoint.delete('remove', '/connections/:name', {
    params: { name: Schema.String },
    error: ConnectionNotFound,
  }),
) {}

const DeniedHosts = Schema.Array(Schema.String)
const DeniedHostPayload = Schema.Struct({ host: Schema.String })

class DeniedHostsGroup extends HttpApiGroup.make('deniedHosts').add(
  HttpApiEndpoint.get('list', '/denied-hosts', { success: DeniedHosts, error: DeniedHostRejected }),
  HttpApiEndpoint.post('add', '/denied-hosts', {
    payload: DeniedHostPayload,
    success: DeniedHosts,
    error: DeniedHostRejected,
  }),
  HttpApiEndpoint.put('replace', '/denied-hosts/:host', {
    params: { host: Schema.String },
    payload: DeniedHostPayload,
    success: DeniedHosts,
    error: DeniedHostRejected,
  }),
  HttpApiEndpoint.delete('remove', '/denied-hosts/:host', {
    params: { host: Schema.String },
    success: DeniedHosts,
    error: DeniedHostRejected,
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
  HttpApiEndpoint.post('start', '/runs', {
    payload: Schema.Struct({
      prompt: Schema.NonEmptyString,
      connectionNames: Schema.Array(Schema.String),
      /** 省くと新しい Workspace で動く */
      workspaceId: Schema.optional(Schema.String),
    }),
    success: Run.pipe(HttpApiSchema.status(202)),
    error: [RunRejected, WorkspaceNotFound, WorkspaceBusy],
  }),
  /** 終わった Run には何もせず、今の Run を返す */
  HttpApiEndpoint.post('cancel', '/runs/:id/cancel', {
    params: { id: Schema.String },
    success: Run,
    error: RunNotFound,
  }),
) {}

class WorkspacesGroup extends HttpApiGroup.make('workspaces').add(
  HttpApiEndpoint.get('list', '/workspaces', { success: Schema.Array(Workspace) }),
  HttpApiEndpoint.get('get', '/workspaces/:id', {
    params: { id: Schema.String },
    success: WorkspaceDetail,
    error: WorkspaceNotFound,
  }),
  /** 作業ファイルと Run の記録を残し、新しい Session に替える。古い Session の会話記録は消す */
  HttpApiEndpoint.post('reset', '/workspaces/:id/reset', {
    params: { id: Schema.String },
    success: Workspace,
    error: [WorkspaceNotFound, WorkspaceBusy],
  }),
  /** 作業ファイル・会話記録・Run の記録を一緒に消す */
  HttpApiEndpoint.delete('remove', '/workspaces/:id', {
    params: { id: Schema.String },
    error: [WorkspaceNotFound, WorkspaceBusy],
  }),
) {}

const UserInstructionPath = { path: Schema.String }

class InstructionsGroup extends HttpApiGroup.make('instructions').add(
  /** Codemode の Action の案内は返さない。Action の一覧は actions の操作で見る */
  HttpApiEndpoint.get('kurumi', '/kurumi-instructions', {
    success: Schema.Array(InstructionFile),
  }),
  HttpApiEndpoint.get('list', '/user-instructions', {
    success: Schema.Array(UserInstructionsEntry),
    error: UserInstructionsRejected,
  }),
  HttpApiEndpoint.get('read', '/user-instructions/file', {
    query: UserInstructionPath,
    success: UserInstructionsFile,
    error: [UserInstructionNotFound, UserInstructionsRejected],
  }),
  HttpApiEndpoint.put('write', '/user-instructions/file', {
    payload: Schema.Struct({
      path: Schema.String,
      content: Schema.String,
      /** 読んだときの hash。省くと、ファイルが無いことを前提にする */
      hash: Schema.optional(Schema.String),
    }),
    success: UserInstructionsEntry,
    error: [UserInstructionsConflict, UserInstructionsRejected],
  }),
  HttpApiEndpoint.delete('remove', '/user-instructions/file', {
    query: { ...UserInstructionPath, hash: Schema.String },
    error: [UserInstructionsConflict, UserInstructionsRejected],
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
  .add(DeniedHostsGroup)
  .add(ActionsGroup)
  .add(RunsGroup)
  .add(WorkspacesGroup)
  .add(InstructionsGroup)
  .prefix('/api') {}
