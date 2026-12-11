import { Schema } from 'effect'

import { Remark, Reply } from './message.ts'

const GatewayEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('refused'),
    status: Schema.Literals([400, 403, 407]),
    host: Schema.optional(Schema.String),
    port: Schema.optional(Schema.Number),
    reason: Schema.optional(Schema.Literals(['denied-host', 'internal-address', 'internal-api'])),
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

/** Claude Code が自分で始めたやり取りや、準備の失敗・異常終了の空の結果は、Run に渡したどの Request にも当たらない */
export const UnmatchedResult = Schema.Struct({
  createdAt: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  text: Schema.String,
})
export type UnmatchedResult = typeof UnmatchedResult.Type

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
  results: Schema.Array(UnmatchedResult),
  events: Schema.Array(GatewayEvent),
  toolCalls: Schema.Array(ToolCall),
})
export type Run = typeof Run.Type

export class RunNotFound extends Schema.TaggedError<RunNotFound>()(
  'RunNotFound',
  { id: Schema.String },
  { httpApiStatus: 404 },
) {}
