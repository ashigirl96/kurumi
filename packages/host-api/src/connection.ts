import { Schema } from 'effect'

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
