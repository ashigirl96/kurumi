import { Schema } from 'effect'

/** 利用者は Agent を名前で指す。名前は作った後で変えられない */
export const Agent = Schema.Struct({
  name: Schema.String,
  createdAt: Schema.Number,
  /** Agent を指定しない操作の行き先 */
  default: Schema.Boolean,
})
export type Agent = typeof Agent.Type

export class AgentRejected extends Schema.TaggedError<AgentRejected>()(
  'AgentRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class AgentNotFound extends Schema.TaggedError<AgentNotFound>()(
  'AgentNotFound',
  { name: Schema.String },
  { httpApiStatus: 404 },
) {}
