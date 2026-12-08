import { formatInZone, type ScheduleRule } from '@kurumi/host-api'

import { latestDue } from './schedule-rule.ts'

export type Decision =
  | { readonly _tag: 'idle' }
  | {
      readonly _tag: 'skip'
      readonly scheduledAt: number
      readonly reason: 'late' | 'previousRunning'
    }
  | { readonly _tag: 'start'; readonly scheduledAt: number }

type Decidable = {
  readonly rule: ScheduleRule
  readonly since: number
  readonly maxLatenessMs: number
  readonly paused: boolean
}

const idle: Decision = { _tag: 'idle' }

/**
 * 1 つの Schedule が、今、何を記録するか。過ぎた予定の時刻が複数あっても、最新の 1 つだけを見る。
 * `recorded` はその時刻の Occurrence の有無、`previousRunning` は同じ Schedule の Occurrence の Run が DB で実行中か
 */
export const decide = (
  s: Decidable,
  now: number,
  recorded: (scheduledAt: number) => boolean,
  previousRunning: boolean,
): Decision => {
  if (s.paused) return idle
  const scheduledAt = latestDue(s.rule, s.since, now)
  if (scheduledAt === undefined || recorded(scheduledAt)) return idle
  if (now - scheduledAt > s.maxLatenessMs) return { _tag: 'skip', scheduledAt, reason: 'late' }
  if (previousRunning) return { _tag: 'skip', scheduledAt, reason: 'previousRunning' }
  return { _tag: 'start', scheduledAt }
}

/** 一度限りの規則に時刻帯は無いので、Host の時刻帯で書く。Agent が「今日」を取り違えないため */
const zoneOf = (rule: ScheduleRule, hostZone: string) =>
  rule.kind === 'once' ? hostZone : rule.timeZone

/** Agent に渡す入力。決まった形の前置きに、Schedule の名前と ID と、予定の時刻を Schedule の時刻帯の日時で書く */
export const occurrenceInput = (
  s: {
    readonly id: string
    readonly name: string
    readonly prompt: string
    readonly rule: ScheduleRule
  },
  scheduledAt: number,
  hostZone: string,
) =>
  `This request comes from the schedule "${s.name}" (id ${s.id}), scheduled for ${formatInZone(scheduledAt, zoneOf(s.rule, hostZone))}.\n\n${s.prompt}`

/** 同じ Schedule の同じ失敗は 1 度だけ知らせ、その Schedule が成功したら忘れる */
export const makeFailureLog = () => {
  const reported = new Map<string, string>()
  return {
    shouldReport: (scheduleId: string, message: string) => {
      if (reported.get(scheduleId) === message) return false
      reported.set(scheduleId, message)
      return true
    },
    succeeded: (scheduleId: string) => void reported.delete(scheduleId),
  }
}
