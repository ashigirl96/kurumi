import type { ScheduleRule } from '@kurumi/host-api'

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
