import { Schema } from 'effect'

import { SessionBusy, SessionNotFound } from './session.ts'

/** WebSocket で繋ぐ。HTTP の応答は WebSocket の client から読めないので、断りも繋いだ後の frame で返す */
export const shellPath = '/api/shell'

export const ShellSize = Schema.Struct({
  columns: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  rows: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
})
export type ShellSize = typeof ShellSize.Type

/** URL の query。`sessionId` を省くと、どの Session にも属さない Shell */
export const ShellQuery = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  columns: Schema.NumberFromString.pipe(Schema.decodeTo(ShellSize.fields.columns)),
  rows: Schema.NumberFromString.pipe(Schema.decodeTo(ShellSize.fields.rows)),
})

export const shellUrl = (
  baseUrl: string,
  { sessionId, columns, rows }: { sessionId?: string | undefined } & ShellSize,
) => {
  const url = new URL(shellPath, baseUrl.replace(/^http/, 'ws'))
  if (sessionId !== undefined) url.searchParams.set('sessionId', sessionId)
  url.searchParams.set('columns', String(columns))
  url.searchParams.set('rows', String(rows))
  return url.toString()
}

/** Shell の準備で止まった理由。利用者に見せる文 */
export class ShellRejected extends Schema.TaggedError<ShellRejected>()('ShellRejected', {
  message: Schema.String,
}) {}

/**
 * client から Host へ。端末のバイトは binary frame で、画面の大きさの変更だけが text frame
 */
const ShellClientFrame = Schema.TaggedStruct('resize', ShellSize.fields)

/**
 * Host から client へ。端末のバイトは binary frame で、これは text frame。
 * 最初の 1 つは `opened` か断りで、断りの後は閉じる。`exited` の後も閉じる
 */
export const ShellServerFrame = Schema.Union([
  Schema.TaggedStruct('opened', {}),
  Schema.TaggedStruct('exited', { code: Schema.Int }),
  SessionNotFound,
  SessionBusy,
  ShellRejected,
])

export const encodeShellServerFrame = Schema.encodeSync(Schema.fromJsonString(ShellServerFrame))
export const decodeShellServerFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(ShellServerFrame),
)
export const encodeShellClientFrame = Schema.encodeSync(Schema.fromJsonString(ShellClientFrame))
export const decodeShellClientFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(ShellClientFrame),
)

export type ShellServerFrame = typeof ShellServerFrame.Type
