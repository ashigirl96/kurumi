import { formatInZone, type ScheduleRule, type ScheduleRuleInput } from '@kurumi/host-api'
import { Cron } from 'croner'

export type Validation =
  | { readonly ok: true; readonly rule: ScheduleRule }
  | { readonly ok: false; readonly reason: string }

export const hostTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

const minute = 60_000
const hour = 3_600_000
const day = 24 * hour

export const defaultMaxLatenessMs = (rule: ScheduleRule) => (rule.kind === 'once' ? day : hour)

const refuse = (reason: string): Validation => ({ ok: false, reason })

type Every = Extract<ScheduleRule, { kind: 'every' }>

const cronOf = (rule: Extract<ScheduleRule, { kind: 'cron' }>) =>
  new Cron(rule.expression, { timezone: rule.timeZone })

const dayNumber = (date: string) => {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number)
  return Date.UTC(y, m - 1, d) / day
}

const dayOf = (ms: number, timeZone: string) => dayNumber(formatInZone(ms, timeZone).slice(0, 10))

const offsetOf = (ms: number, timeZone: string) => {
  const [, sign, hh, mm] = /([+-])([0-9]{2}):([0-9]{2})$/.exec(formatInZone(ms, timeZone)) ?? []
  return (sign === '-' ? -1 : 1) * (Number(hh) * hour + Number(mm) * minute)
}

// 存在しない時刻は隙間の前の時差で読んで先へずらし、2 度ある時刻は早い方にする
const instantOf = (dayNo: number, at: string, timeZone: string) => {
  const [h = 0, m = 0] = at.split(':').map(Number)
  const wall = dayNo * day + h * hour + m * minute
  const before = offsetOf(wall - day, timeZone)
  const after = offsetOf(wall + day, timeZone)
  const valid = [before, after]
    .map((offset) => wall - offset)
    .filter((t) => offsetOf(t, timeZone) === wall - t)
  return valid.length > 0 ? Math.min(...valid) : wall - before
}

// 1970-01-01 は木曜なので、3 日ずらすと月曜始まりの週になる
const weekOf = (dayNo: number) => Math.floor((dayNo + 3) / 7)
const weekdayOf = (dayNo: number) => (((dayNo + 4) % 7) + 7) % 7

const runsOn = (rule: Every, dayNo: number, anchorDay: number) => {
  if (dayNo < anchorDay) return false
  if ('days' in rule.every) return (dayNo - anchorDay) % rule.every.days === 0
  const weekdays = rule.weekdays ?? [weekdayOf(anchorDay)]
  return (
    weekdays.includes(weekdayOf(dayNo)) &&
    (weekOf(dayNo) - weekOf(anchorDay)) % rule.every.weeks === 0
  )
}

// 1 周期は最大 366 週
const searchDays = 366 * 7 + 1

const nextEvery = (rule: Every, after: number): number | undefined => {
  const anchorDay = dayNumber(rule.anchor)
  const today = dayOf(after, rule.timeZone)
  // 前日から数えて時差の違いで取りこぼさない
  for (let dayNo = Math.max(today - 1, anchorDay); dayNo <= today + searchDays; dayNo++) {
    if (!runsOn(rule, dayNo, anchorDay)) continue
    const at = instantOf(dayNo, rule.at, rule.timeZone)
    if (at > after) return at
  }
  return undefined
}

const latestEvery = (rule: Every, since: number, now: number): number | undefined => {
  const anchorDay = dayNumber(rule.anchor)
  const today = dayOf(now, rule.timeZone)
  const oldest = Math.max(anchorDay, dayOf(since, rule.timeZone) - 1, today - searchDays)
  // 翌日から数えて時差の違いで取りこぼさない
  for (let dayNo = today + 1; dayNo >= oldest; dayNo--) {
    if (!runsOn(rule, dayNo, anchorDay)) continue
    const at = instantOf(dayNo, rule.at, rule.timeZone)
    if (at <= now) return at > since ? at : undefined
  }
  return undefined
}

const next = (rule: ScheduleRule, after: number): number | undefined => {
  if (rule.kind === 'once') {
    const at = Date.parse(rule.at)
    return at > after ? at : undefined
  }
  if (rule.kind === 'cron') return cronOf(rule).nextRun(new Date(after))?.getTime()
  return nextEvery(rule, after)
}

/** `after` より後の予定の時刻を、早い順に `count` 件まで */
export const nextTimes = (rule: ScheduleRule, after: number, count: number): number[] => {
  const times: number[] = []
  for (let at = after; times.length < count;) {
    const found = next(rule, at)
    if (found === undefined) break
    times.push(found)
    at = found
  }
  return times
}

/** `since` より後で `now` 以前の予定の時刻のうち、最も遅いもの。`now` ちょうどの時刻も含む */
export const latestDue = (rule: ScheduleRule, since: number, now: number): number | undefined => {
  if (rule.kind === 'once') {
    const at = Date.parse(rule.at)
    return at > since && at <= now ? at : undefined
  }
  if (rule.kind === 'every') return latestEvery(rule, since, now)
  // croner の previousRuns は基準の時刻を含まない
  const at = cronOf(rule)
    .previousRuns(1, new Date(now + 1))[0]
    ?.getTime()
  return at !== undefined && at > since ? at : undefined
}

const stepsDivide = (field: string, size: number) =>
  field.split(',').every((part) => {
    const step = part.split('/')[1]
    return (
      step === undefined || (/^[0-9]+$/.test(step) && Number(step) > 0 && size % Number(step) === 0)
    )
  })

const unset = (field: string) => field === '*' || field === '?'

const validateCron = (expression: string, timeZone: string, now: number): Validation => {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return refuse('cron takes 5 fields: minute hour day month weekday')
  const [minuteField = '', hourField = '', dayField = '', , weekdayField = ''] = fields
  if (!unset(dayField) && !unset(weekdayField))
    return refuse('the day of month and the day of week cannot both be set')
  if (dayField.includes('/')) return refuse('the day of month cannot have a step (/n)')
  if (!stepsDivide(minuteField, 60)) return refuse('the minute step (/n) must divide 60')
  if (!stepsDivide(hourField, 24)) return refuse('the hour step (/n) must divide 24')
  const rule: ScheduleRule = { kind: 'cron', expression: expression.trim(), timeZone }
  try {
    // 5 欄の式は分が最小の単位なので、間隔が 1 分より短い式は 5 欄の確かめで断っている
    if (nextTimes(rule, now, 1).length === 0) return refuse('this expression never occurs again')
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error))
  }
  return { ok: true, rule }
}

const isInteger = (value: number, min: number, max: number) =>
  Number.isInteger(value) && value >= min && value <= max

const validateEvery = (
  input: Extract<ScheduleRuleInput, { kind: 'every' }>,
  timeZone: string,
): Validation => {
  const { days, weeks } = input.every
  if ((days === undefined) === (weeks === undefined))
    return refuse('every takes exactly one of days and weeks')
  const step = days ?? weeks!
  if (!isInteger(step, 1, 366)) return refuse('the every N must be an integer from 1 to 366')
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(input.at))
    return refuse('the every time must be HH:MM')
  if (
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(input.anchor) ||
    new Date(dayNumber(input.anchor) * day).toISOString().slice(0, 10) !== input.anchor
  )
    return refuse('the every anchor must be a real date, YYYY-MM-DD')
  const { weekdays } = input
  if (weekdays !== undefined && days !== undefined)
    return refuse('weekdays only apply to every N weeks')
  if (weekdays !== undefined && !(weekdays.length > 0 && weekdays.every((d) => isInteger(d, 0, 6))))
    return refuse('weekdays take 1 or more integers from 0 (Sunday) to 6 (Saturday)')
  return {
    ok: true,
    rule: {
      kind: 'every',
      every: days === undefined ? { weeks: step } : { days: step },
      at: input.at,
      anchor: input.anchor,
      ...(weekdays !== undefined && {
        weekdays: [...new Set<number>(weekdays)].toSorted((a, b) => a - b),
      }),
      timeZone,
    },
  }
}

const knownZone = (timeZone: string) => {
  try {
    formatInZone(0, timeZone)
    return true
  } catch {
    return false
  }
}

/** 規則を 1 度だけ確かめ、時刻帯を決めた規則にする。時刻帯を省いたら `hostZone` */
export const validateRule = (
  input: ScheduleRuleInput,
  now: number,
  hostZone: string,
): Validation => {
  if (input.kind === 'once') {
    if (!/(Z|[+-][0-9]{2}:[0-9]{2})$/.test(input.at))
      return refuse('the once time needs an offset, e.g. 2026-12-05T09:00:00+09:00')
    const ms = Date.parse(input.at)
    if (Number.isNaN(ms)) return refuse('the once time cannot be read')
    if (ms <= now) return refuse('the once time is in the past')
    return { ok: true, rule: { kind: 'once', at: input.at } }
  }
  const timeZone = input.timeZone ?? hostZone
  if (!knownZone(timeZone)) return refuse(`unknown time zone: ${timeZone}`)
  return input.kind === 'cron'
    ? validateCron(input.expression, timeZone, now)
    : validateEvery(input, timeZone)
}
