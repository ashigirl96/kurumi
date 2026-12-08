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

const zoneOf = (rule: ScheduleRule, hostZone: string) =>
  rule.kind === 'once' ? hostZone : rule.timeZone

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
