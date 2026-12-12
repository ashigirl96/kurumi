import { Schema } from 'effect'

import { RunStatus } from './run.ts'

export const ScheduleRule = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('once'), at: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('cron'),
    expression: Schema.String,
    timeZone: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal('every'),
    every: Schema.Union([
      Schema.Struct({ days: Schema.Number }),
      Schema.Struct({ weeks: Schema.Number }),
    ]),
    at: Schema.String,
    anchor: Schema.String,
    weekdays: Schema.optional(Schema.Array(Schema.Number)),
    timeZone: Schema.String,
  }),
])
export type ScheduleRule = typeof ScheduleRule.Type

const timeZoneInput = Schema.optional(
  Schema.String.annotate({
    description: "IANA time zone, e.g. 'Asia/Tokyo'. Defaults to the Host's time zone.",
  }),
)

export const ScheduleRuleInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('once'),
    at: Schema.String.annotate({
      description: "ISO 8601 date and time with an offset, e.g. '2026-12-24T09:00:00+09:00'.",
    }),
  }).annotate({ description: 'Fires one time.' }),
  Schema.Struct({
    kind: Schema.Literal('cron'),
    expression: Schema.String.annotate({
      description: "Five fields, e.g. '0 9 * * 1-5'. `L`, `#` and `W` are supported.",
    }),
    timeZone: timeZoneInput,
  }).annotate({ description: 'Fires by a cron expression.' }),
  Schema.Struct({
    kind: Schema.Literal('every'),
    every: Schema.Struct({
      days: Schema.optional(Schema.Finite),
      weeks: Schema.optional(Schema.Finite),
    }).annotate({ description: 'Either `{ "days": N }` or `{ "weeks": N }`.' }),
    at: Schema.String.annotate({ description: "Time of day, 'HH:MM'." }),
    anchor: Schema.String.annotate({
      description: "Date 'YYYY-MM-DD' the counting of days or weeks starts from.",
    }),
    weekdays: Schema.optional(
      Schema.Array(Schema.Finite).annotate({
        description: 'Days of the week to fire on, where 0 is Sunday.',
      }),
    ),
    timeZone: timeZoneInput,
  }).annotate({ description: 'Fires every N days or weeks, counted from `anchor`.' }),
])
export type ScheduleRuleInput = typeof ScheduleRuleInput.Type

export const Schedule = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** 属する Agent の名前。登録で決まり、変わらない */
  agent: Schema.String,
  prompt: Schema.String,
  rule: ScheduleRule,
  maxLatenessMs: Schema.Number,
  /** 一時停止は利用者が決める。終了は、一度限りの日時が登録・再開より前か、Occurrence が記録されたとき */
  status: Schema.Literals(['active', 'paused', 'ended']),
  /** 有効なときだけ、今より後の予定の時刻を 3 件まで */
  next: Schema.Array(Schema.Number),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})
export type Schedule = typeof Schedule.Type

/** 1 つの予定の時刻を処理した結果。Run を始めたか、理由を付けて見送ったかのどちらか */
export const Occurrence = Schema.Struct({
  id: Schema.String,
  scheduleId: Schema.String,
  scheduledAt: Schema.Number,
  recordedAt: Schema.Number,
  outcome: Schema.Union([
    /** 依頼の文は、Run の Session の Occurrence の Request が持つ */
    Schema.TaggedStruct('started', {
      /** その Session を消すと、Run も無くなる */
      run: Schema.optional(
        Schema.Struct({ id: Schema.String, sessionId: Schema.String, status: RunStatus }),
      ),
    }),
    /** `late` は遅れの上限を過ぎた、`previousRunning` は同じ Schedule の前の Occurrence の Run がまだ動いている */
    Schema.TaggedStruct('skipped', { reason: Schema.Literals(['late', 'previousRunning']) }),
  ]),
})
export type Occurrence = typeof Occurrence.Type

export const ScheduleDetail = Schema.Struct({
  schedule: Schedule,
  /** 予定の時刻の新しい順 */
  occurrences: Schema.Array(Occurrence),
})
export type ScheduleDetail = typeof ScheduleDetail.Type

/** 時刻帯の壁時計で書いた ISO の日時。`Intl` が読めない時刻帯は RangeError */
export const formatInZone = (ms: number, timeZone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'longOffset',
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  )
  const offset = (parts['timeZoneName'] ?? 'GMT').replace('GMT', '') || '+00:00'
  return `${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}:${parts['second']}${offset}`
}

export const formatScheduleTime = (rule: ScheduleRule, ms: number) =>
  formatInZone(ms, rule.kind === 'once' ? 'UTC' : rule.timeZone)

const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export const describeRule = (rule: ScheduleRule) => {
  if (rule.kind === 'once') return `once at ${rule.at}`
  if (rule.kind === 'cron') return `cron ${rule.expression} (${rule.timeZone})`
  const step = 'days' in rule.every ? `${rule.every.days} days` : `${rule.every.weeks} weeks`
  const on =
    rule.weekdays === undefined ? '' : ` on ${rule.weekdays.map((d) => weekdayNames[d]).join(',')}`
  return `every ${step}${on} at ${rule.at} from ${rule.anchor} (${rule.timeZone})`
}

export class ScheduleRejected extends Schema.TaggedError<ScheduleRejected>()(
  'ScheduleRejected',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class ScheduleNotFound extends Schema.TaggedError<ScheduleNotFound>()(
  'ScheduleNotFound',
  { id: Schema.String },
  { httpApiStatus: 404 },
) {}
