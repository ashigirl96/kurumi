import { Schema } from 'effect'

const Attachment = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('header'), header: Schema.String, prefix: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('basic'), username: Schema.String }),
])

const Destination = Schema.Struct({ host: Schema.String, port: Schema.Number, attach: Attachment })

export const Connection = Schema.Struct({
  name: Schema.String,
  destinations: Schema.Array(Destination),
  /** Connection を足しただけでは、どの Agent も使えない。使わせるには Grant を足す */
  plugin: Schema.optional(Schema.Struct({ name: Schema.String })),
})
export type Connection = typeof Connection.Type

/** Agent が Connection を使ってよい権限 */
export const Grant = Schema.Struct({
  connection: Schema.String,
  destinations: Schema.Array(Destination),
  /** Plugin を無効にすると Run に Plugin の Action が渡らなくなるが、Credential は使える */
  plugin: Schema.optional(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })),
})
export type Grant = typeof Grant.Type

export class GrantRejected extends Schema.TaggedError<GrantRejected>()(
  'GrantRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export const Template = Schema.Struct({
  name: Schema.String,
  destinations: Schema.Array(Destination),
  secretPrefix: Schema.String,
  plugin: Schema.optional(Schema.String),
})
export type Template = typeof Template.Type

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
