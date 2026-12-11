import { Schema } from 'effect'

import { Message } from './message.ts'
import { Run } from './run.ts'

export const Session = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.Number,
  /** Session が属する Agent の名前。Session を作ったときに決まり、変わらない */
  agent: Schema.String,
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
      /** `kurumi shell` がこの Session の Session Workspace を開いている */
      Schema.TaggedStruct('shell', {}),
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
          shell: 'a shell is open in it; exit the shell first',
          staleSandbox:
            'the old agent sandbox is not confirmed gone; try again once its container is removed',
        }[reason._tag]
  }`
