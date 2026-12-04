import { Cron } from 'croner'

export type Rule =
  | { readonly kind: 'once'; readonly at: string }
  | { readonly kind: 'cron'; readonly expression: string; readonly timeZone: string }
  | {
      readonly kind: 'every'
      readonly every: { readonly days: number } | { readonly weeks: number }
      readonly at: string
      readonly anchor: string
      readonly weekdays?: readonly number[]
      readonly timeZone: string
    }

export type Validation =
  | { readonly ok: true; readonly rule: Rule }
  | { readonly ok: false; readonly reason: string }

export const hostTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

const hour = 3_600_000
const minute = 60_000

export const zoneOf = (rule: Rule) => (rule.kind === 'once' ? hostTimeZone() : rule.timeZone)

/** 時差付きの ISO の日時。エージェントが「今日」を取り違えないように、予定の時刻帯の壁時計で渡す */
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
  const offset = (parts.timeZoneName ?? 'GMT').replace('GMT', '') || '+00:00'
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`
}

export const defaultLateLimitMs = (rule: Rule) => (rule.kind === 'once' ? 24 * hour : hour)

const refuse = (reason: string): Validation => ({ ok: false, reason })

const cronOf = (rule: Extract<Rule, { kind: 'cron' }>) =>
  new Cron(rule.expression, { timezone: rule.timeZone })

export const next = (rule: Rule, after: number): number | undefined => {
  switch (rule.kind) {
    case 'once': {
      const at = Date.parse(rule.at)
      return at > after ? at : undefined
    }
    case 'cron':
      return cronOf(rule).nextRun(new Date(after))?.getTime()
    case 'every':
      throw new Error('an every rule cannot be scheduled yet')
  }
}

export const preview = (rule: Rule, after: number): number[] => {
  const times: number[] = []
  let at = after
  for (let i = 0; i < (rule.kind === 'once' ? 1 : 3); i++) {
    const found = next(rule, at)
    if (found === undefined) break
    times.push(found)
    at = found
  }
  return times
}

export const describeRule = (rule: Rule): string => {
  switch (rule.kind) {
    case 'once':
      return `${rule.at} に 1 回`
    case 'cron':
      return `cron ${rule.expression}（${rule.timeZone}）`
    case 'every':
      return 'every'
  }
}

const stepsDivide = (field: string, size: number) =>
  field.split(',').every((part) => {
    const step = part.split('/')[1]
    return (
      step === undefined || (/^[0-9]+$/.test(step) && Number(step) > 0 && size % Number(step) === 0)
    )
  })

const validateCron = (expression: string, timeZone: string, now: number): Validation => {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return refuse('cron は分・時・日・月・曜日の 5 欄だけを受け付ける')
  const [minuteField = '', hourField = '', dayField = '', , weekdayField = ''] = fields
  const unset = (field: string) => field === '*' || field === '?'
  if (!unset(dayField) && !unset(weekdayField)) return refuse('日と曜日は両方を指定できない')
  if (dayField.includes('/')) return refuse('日の欄に /n は使えない')
  if (!stepsDivide(minuteField, 60)) return refuse('分の /n は 60 の約数にする')
  if (!stepsDivide(hourField, 24)) return refuse('時の /n は 24 の約数にする')
  const rule: Rule = { kind: 'cron', expression: expression.trim(), timeZone }
  try {
    const times = preview(rule, now)
    if (times.length === 0) return refuse('この式は二度と起きない')
    let at = now
    let previous: number | undefined
    for (let i = 0; i < 60; i++) {
      const found = next(rule, at)
      if (found === undefined) break
      if (previous !== undefined && found - previous < minute)
        return refuse('間隔は 1 分以上にする')
      previous = found
      at = found
    }
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error))
  }
  return { ok: true, rule }
}

export const validate = (input: unknown, now: number, zone: string): Validation => {
  if (typeof input !== 'object' || input === null) return refuse('規則はオブジェクトで渡す')
  const record = input as Record<string, unknown>
  if (record.kind === 'cron') {
    if (typeof record.expression !== 'string') return refuse('cron の式は文字列で渡す')
    return validateCron(record.expression, zone, now)
  }
  if (record.kind === 'once') {
    const at = record.at
    if (typeof at !== 'string' || !/(Z|[+-][0-9]{2}:[0-9]{2})$/.test(at))
      return refuse('once の時刻は時差付きの ISO の日時で渡す')
    const ms = Date.parse(at)
    if (Number.isNaN(ms)) return refuse('once の時刻が読めない')
    if (ms <= now) return refuse('once の時刻が過去')
    return { ok: true, rule: { kind: 'once', at } }
  }
  if (record.kind === 'every') return refuse('every はまだ扱えない')
  return refuse('規則の種類は once か cron')
}
