import { Schema } from 'effect'

/** 成功した Run の中にも失敗の Reply がある */
export const Reply = Schema.TaggedStruct('reply', {
  id: Schema.String,
  runId: Schema.String,
  createdAt: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  text: Schema.String,
  /** 答えた Request。どれもこの Reply より前に記録されている */
  requestIds: Schema.Array(Schema.String),
})
export type Reply = typeof Reply.Type

/** Agent が Run の中で利用者に向けて出す途中の発言。どの Request にも答えない */
export const Remark = Schema.TaggedStruct('remark', {
  id: Schema.String,
  runId: Schema.String,
  createdAt: Schema.Number,
  text: Schema.String,
})
export type Remark = typeof Remark.Type

export const RequestStatus = Schema.Union([
  /** `scheduled` は、その Session に動いている Run があるか、その Run が終わったら次の Run を始める要求が立っているか */
  Schema.TaggedStruct('pending', { scheduled: Schema.Boolean }),
  /** Agent が読んだとは限らない */
  Schema.TaggedStruct('delivered', { runId: Schema.String }),
  Schema.TaggedStruct('answered', { runId: Schema.String, replyId: Schema.String }),
  /** Agent が読んだかもしれないので、渡し直さない */
  Schema.TaggedStruct('unanswered', { runId: Schema.String }),
])
export type RequestStatus = typeof RequestStatus.Type

/** Request の送り手。Schedule の欄は書いた時点の値で、Schedule を消しても残る */
const RequestOrigin = Schema.Union([
  Schema.TaggedStruct('user', {}),
  Schema.TaggedStruct('occurrence', {
    scheduleId: Schema.String,
    scheduleName: Schema.String,
    scheduledAt: Schema.Number,
    occurrenceId: Schema.String,
    scheduleRemoved: Schema.Boolean,
  }),
])

export const Request = Schema.TaggedStruct('request', {
  id: Schema.String,
  sessionId: Schema.String,
  origin: RequestOrigin,
  text: Schema.String,
  receivedAt: Schema.Number,
  status: RequestStatus,
  reply: Schema.optional(Reply),
})
export type Request = typeof Request.Type

export const Message = Schema.Union([Request, Reply, Remark])
export type Message = typeof Message.Type

export class MessageRejected extends Schema.TaggedError<MessageRejected>()(
  'MessageRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class RequestNotFound extends Schema.TaggedError<RequestNotFound>()(
  'RequestNotFound',
  { id: Schema.String },
  { httpApiStatus: 404 },
) {}
