import { Schema } from 'effect'
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from 'effect/http-api'

import { Action, ActionsUnavailable } from './action.ts'
import { Agent, AgentNotFound, AgentRejected } from './agent.ts'
import {
  Connection,
  ConnectionNotFound,
  ConnectionRejected,
  Grant,
  GrantRejected,
  Template,
} from './connection.ts'
import { HostStatus } from './host.ts'
import { MessageRejected, Request, RequestNotFound } from './message.ts'
import { Run, RunNotFound } from './run.ts'
import {
  Schedule,
  ScheduleDetail,
  ScheduleNotFound,
  ScheduleRejected,
  ScheduleRuleInput,
} from './schedule.ts'
import { Session, SessionBusy, SessionDetail, SessionNotFound } from './session.ts'

export * from './action.ts'
export * from './agent.ts'
export * from './connection.ts'
export * from './host.ts'
export * from './message.ts'
export * from './run.ts'
export * from './schedule.ts'
export * from './session.ts'
export * from './shell.ts'

class HostGroup extends HttpApiGroup.make('host', { topLevel: true }).add(
  HttpApiEndpoint.get('status', '/status', { success: HostStatus }),
) {}

class AgentsGroup extends HttpApiGroup.make('agents').add(
  HttpApiEndpoint.get('list', '/agents', { success: Schema.Array(Agent) }),
  HttpApiEndpoint.post('create', '/agents', {
    payload: Schema.Struct({ name: Schema.String }),
    success: Agent.pipe(HttpApiSchema.status(201)),
    error: AgentRejected,
  }),
  HttpApiEndpoint.put('setDefault', '/agents/default', {
    payload: Schema.Struct({ name: Schema.String }),
    success: Agent,
    error: AgentNotFound,
  }),
  /** Agent Home・Session・Schedule・Grant を消す。Default Agent と、Run か Shell が動いている Agent は断る */
  HttpApiEndpoint.delete('remove', '/agents/:name', {
    params: { name: Schema.String },
    error: [AgentNotFound, AgentRejected],
  }),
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
  HttpApiEndpoint.put('replaceCredential', '/connections/:name/credential', {
    params: { name: Schema.String },
    payload: Schema.Struct({ secret: Schema.String }),
    success: Connection,
    error: [ConnectionRejected, ConnectionNotFound],
  }),
) {}

/** `agent` は Agent の名前。省くと Default Agent */
const agentQuery = { agent: Schema.optional(Schema.String) }

class GrantsGroup extends HttpApiGroup.make('grants').add(
  HttpApiEndpoint.get('list', '/grants', {
    query: agentQuery,
    success: Schema.Array(Grant),
    error: [GrantRejected, AgentNotFound],
  }),
  HttpApiEndpoint.post('add', '/grants', {
    payload: Schema.Struct({ connection: Schema.String, ...agentQuery }),
    success: Grant.pipe(HttpApiSchema.status(201)),
    error: [GrantRejected, AgentNotFound],
  }),
  HttpApiEndpoint.delete('remove', '/grants/:connection', {
    params: { connection: Schema.String },
    query: agentQuery,
    error: [GrantRejected, AgentNotFound],
  }),
  HttpApiEndpoint.put('setPluginEnabled', '/grants/:connection/plugin/enabled', {
    params: { connection: Schema.String },
    payload: Schema.Struct({ enabled: Schema.Boolean, ...agentQuery }),
    success: Grant,
    error: [GrantRejected, AgentNotFound],
  }),
) {}

class ActionsGroup extends HttpApiGroup.make('actions').add(
  HttpApiEndpoint.get('list', '/actions', {
    query: agentQuery,
    success: Schema.Array(Action),
    error: [ActionsUnavailable, AgentNotFound],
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
      /** 省くと新しい Session ができる。続ける Session の Agent は Session から決まるので、`agent` と同時には渡せない */
      sessionId: Schema.optional(Schema.String),
      /** 新しい Session の Agent の名前。省くと Default Agent */
      ...agentQuery,
    }),
    success: Request.pipe(HttpApiSchema.status(202)),
    error: [MessageRejected, SessionNotFound, SessionBusy, AgentNotFound],
  }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' }),
  HttpApiEndpoint.get('get', '/messages/:id', {
    params: { id: Schema.String },
    success: Request,
    error: RequestNotFound,
  }),
) {}

class SessionsGroup extends HttpApiGroup.make('sessions').add(
  HttpApiEndpoint.get('list', '/sessions', {
    query: agentQuery,
    success: Schema.Array(Session),
    error: AgentNotFound,
  }),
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

const scheduleList = HttpApiEndpoint.get('list', '/schedules', {
  success: Schema.Array(Schedule),
}).annotate(OpenApi.Description, 'List all Schedules.')

const scheduleAddFields = {
  name: Schema.NonEmptyString,
  prompt: schedulePrompt,
  rule: ScheduleRuleInput,
  maxLatenessMs: Schema.optional(maxLatenessMs),
}

const scheduleAddDescription =
  'Create a Schedule that starts a new Session at the times its rule gives. A rule that is invalid, never fires or is in the past is refused with the reason; read `next` in the answer to check the times.'

const scheduleAdd = HttpApiEndpoint.post('add', '/schedules', {
  payload: Schema.Struct(scheduleAddFields),
  success: Schedule.pipe(HttpApiSchema.status(201)),
  error: ScheduleRejected,
})
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' })
  .annotate(OpenApi.Description, scheduleAddDescription)

const scheduleGet = HttpApiEndpoint.get('get', '/schedules/:id', {
  params: { id: Schema.String },
  success: ScheduleDetail,
  error: ScheduleNotFound,
}).annotate(OpenApi.Description, 'Get one Schedule and its occurrences.')

/** 変えられるのは name・prompt・rule・maxLatenessMs だけで、属する Agent は変わらない */
const scheduleSet = HttpApiEndpoint.patch('set', '/schedules/:id', {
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
  )

const schedulePause = HttpApiEndpoint.post('pause', '/schedules/:id/pause', {
  params: { id: Schema.String },
  success: Schedule,
  error: ScheduleNotFound,
}).annotate(OpenApi.Description, 'Pause a Schedule. Does nothing to a paused one.')

const scheduleResume = HttpApiEndpoint.post('resume', '/schedules/:id/resume', {
  params: { id: Schema.String },
  success: Schedule,
  error: ScheduleNotFound,
}).annotate(
  OpenApi.Description,
  'Resume a paused Schedule. Times before the resume are skipped. Does nothing to one that is not paused.',
)

const scheduleRemove = HttpApiEndpoint.delete('remove', '/schedules/:id', {
  params: { id: Schema.String },
  error: ScheduleNotFound,
}).annotate(OpenApi.Description, 'Delete a Schedule and its occurrences.')

/** Agent は Internal API で Agent を渡せず、Schedule は Run の名札の Agent に属する */
export class SchedulesGroup extends HttpApiGroup.make('schedules').add(
  scheduleList,
  scheduleAdd,
  scheduleGet,
  scheduleSet,
  schedulePause,
  scheduleResume,
  scheduleRemove,
) {}

/** Host API だけが、登録で Agent を選び、一覧を Agent で絞れる */
class HostSchedulesGroup extends HttpApiGroup.make('schedules').add(
  HttpApiEndpoint.get('list', '/schedules', {
    query: agentQuery,
    success: Schema.Array(Schedule),
    error: AgentNotFound,
  }).annotate(OpenApi.Description, 'List Schedules, only those of the Agent when given.'),
  HttpApiEndpoint.post('add', '/schedules', {
    payload: Schema.Struct({ ...scheduleAddFields, ...agentQuery }),
    success: Schedule.pipe(HttpApiSchema.status(201)),
    error: [ScheduleRejected, AgentNotFound],
  })
    .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' })
    .annotate(OpenApi.Description, scheduleAddDescription),
  scheduleGet,
  scheduleSet,
  schedulePause,
  scheduleResume,
  scheduleRemove,
) {}

export class HostApi extends HttpApi.make('kurumi-host')
  .add(HostGroup)
  .add(AgentsGroup)
  .add(ConnectionsGroup)
  .add(GrantsGroup)
  .add(ActionsGroup)
  .add(RunsGroup)
  .add(MessagesGroup)
  .add(SessionsGroup)
  .add(HostSchedulesGroup)
  .prefix('/api') {}
