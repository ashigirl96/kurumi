import { Schema } from 'effect'

export const Action = Schema.Struct({
  plugin: Schema.String,
  action: Schema.String,
  access: Schema.Literals(['read', 'write']),
  description: Schema.String,
})
export type Action = typeof Action.Type

export class ActionsUnavailable extends Schema.TaggedError<ActionsUnavailable>()(
  'ActionsUnavailable',
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}
