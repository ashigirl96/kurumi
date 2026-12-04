import { Cron } from 'croner'

export type ScheduleRule =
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
  | { readonly ok: true; readonly rule: ScheduleRule }
  | { readonly ok: false; readonly reason: string }

export const hostTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

const hour = 3_600_000
const minute = 60_000

export const zoneOf = (rule: ScheduleRule) =>
  rule.kind === 'once' ? hostTimeZone() : rule.timeZone

/** エージェントが「今日」を取り違えないように、予定の時刻帯の壁時計で渡す */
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

export const readableTime = (ms: number, timeZone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('ja-JP', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  )
  return `${parts.year}-${parts.month}-${parts.day} (${parts.weekday}) ${parts.hour}:${parts.minute} ${timeZone}`
}

const weekdayNames = ['日', '月', '火', '水', '木', '金', '土']

const wallParts = (ms: number, timeZone: string) =>
  Object.fromEntries(
    new Intl.DateTimeFormat('ja-JP', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  )

const clock = (hh: string | number, mm: string | number) =>
  `${Number(hh)}:${String(mm).padStart(2, '0')}`

export const absoluteTime = (ms: number, timeZone: string, now: number) => {
  const t = wallParts(ms, timeZone)
  const year = wallParts(now, timeZone).year
  const zone = timeZone === hostTimeZone() ? '' : ` ${timeZone}`
  const date = t.year === year ? `${t.month}/${t.day}` : `${t.year}/${t.month}/${t.day}`
  return `${date} (${t.weekday}) ${clock(t.hour!, t.minute!)}${zone}`
}

const cronDays = (field: string): number[] | undefined => {
  const days = new Set<number>()
  for (const part of field.split(',')) {
    const [from, to = from] = part.split('-')
    if (!/^[0-7]$/.test(from ?? '') || !/^[0-7]$/.test(to ?? '')) return undefined
    for (let d = Number(from); d <= Number(to); d++) days.add(d % 7)
  }
  return [...days].toSorted((a, b) => a - b)
}

const daysWords = (days: readonly number[]) => {
  if (days.length === 7) return undefined
  if (days.join() === '1,2,3,4,5') return '平日'
  return days.map((d) => weekdayNames[d]).join('・')
}

const cronWords = (expression: string) => {
  const [minuteField = '', hourField = '', dayField = '', monthField = '', weekdayField = ''] =
    expression.trim().split(/\s+/)
  if (!/^[0-9]{1,2}$/.test(minuteField) || !/^[0-9]{1,2}$/.test(hourField)) return undefined
  const at = clock(hourField, minuteField)
  if (monthField !== '*') return undefined
  const anyDay = dayField === '*' || dayField === '?'
  const anyWeekday = weekdayField === '*' || weekdayField === '?'
  if (anyDay && anyWeekday) return `毎日 ${at}`
  if (anyDay) {
    const days = cronDays(weekdayField)
    if (days === undefined) return undefined
    const words = daysWords(days)
    if (words === undefined) return `毎日 ${at}`
    return words === '平日' ? `平日 ${at}` : `毎週 ${words}${days.length === 1 ? '曜' : ''} ${at}`
  }
  if (anyWeekday && /^[0-9]{1,2}$/.test(dayField)) return `毎月 ${Number(dayField)} 日 ${at}`
  return undefined
}

const startNote = (anchor: string, timeZone: string, now: number) => {
  const [year = '', month = '', day = ''] = anchor.split('-')
  const date =
    Number(year) === Number(wallParts(now, timeZone).year)
      ? `${Number(month)}/${Number(day)}`
      : `${Number(year)}/${Number(month)}/${Number(day)}`
  return `${date} から`
}

const bracket = (notes: readonly string[]) => (notes.length === 0 ? '' : `（${notes.join('、')}）`)

// 起点を何週も前へずらしても、毎日・毎週の規則の曜日は変わらない。それで最初の回が変わるなら、起点が最初の回を遅らせている
const delayedStart = (rule: Every, createdAt: number) => {
  const first = next(rule, createdAt)
  const early = new Date((dayNumber(rule.anchor) - 7 * 1000) * day).toISOString().slice(0, 10)
  return first !== undefined && first !== next({ ...rule, anchor: early }, createdAt)
    ? formatInZone(first, rule.timeZone).slice(0, 10)
    : undefined
}

/** 繰り返しは次の時刻を並べず、規則の言葉だけで書く。起点が回の並びを決めるか、最初の回を登録より後へ遅らせるときは、その日付を添える */
export const ruleWords = (
  rule: ScheduleRule,
  now: number,
  createdAt = now,
): { readonly when: string; readonly unworded?: string } => {
  const zone = rule.kind === 'once' || rule.timeZone === hostTimeZone() ? [] : [rule.timeZone]
  if (rule.kind === 'once') return { when: absoluteTime(Date.parse(rule.at), zoneOf(rule), now) }
  if (rule.kind === 'cron') {
    const words = cronWords(rule.expression)
    return words === undefined
      ? { when: `決まった規則で繰り返し${bracket(zone)}`, unworded: rule.expression }
      : { when: `${words}${bracket(zone)}` }
  }
  const [hh = '0', mm = '0'] = rule.at.split(':')
  const at = clock(hh, mm)
  const cycle = 'days' in rule.every ? rule.every.days : rule.every.weeks
  const start = cycle === 1 ? delayedStart(rule, createdAt) : rule.anchor
  const notes = start === undefined ? zone : [...zone, startNote(start, rule.timeZone, now)]
  if ('days' in rule.every)
    return {
      when: `${rule.every.days === 1 ? '毎日' : `${rule.every.days} 日ごと`} ${at}${bracket(notes)}`,
    }
  const days = rule.weekdays ?? [weekdayOf(dayNumber(rule.anchor))]
  const on = `${daysWords(days) ?? '毎日'}${days.length === 1 ? '曜' : ''}`
  const every =
    rule.every.weeks === 1 ? '毎週' : rule.every.weeks === 2 ? '隔週' : `${rule.every.weeks} 週ごと`
  return { when: `${every} ${on} ${at}${bracket(notes)}` }
}

export const defaultLateLimitMs = (rule: ScheduleRule) => (rule.kind === 'once' ? 24 * hour : hour)

const refuse = (reason: string): Validation => ({ ok: false, reason })

const cronOf = (rule: Extract<ScheduleRule, { kind: 'cron' }>) =>
  new Cron(rule.expression, { timezone: rule.timeZone })

type Every = Extract<ScheduleRule, { kind: 'every' }>

const day = 24 * hour

const dayNumber = (date: string) => {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number)
  return Date.UTC(y, m - 1, d) / day
}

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

const nextEvery = (rule: Every, after: number): number | undefined => {
  const anchorDay = dayNumber(rule.anchor)
  const today = dayNumber(formatInZone(after, rule.timeZone).slice(0, 10))
  // 前日から数えて時差の違いで取りこぼさず、1 周期の最大の 366 週まで見る
  for (let dayNo = Math.max(today - 1, anchorDay); dayNo <= today + 366 * 7 + 1; dayNo++) {
    if (!runsOn(rule, dayNo, anchorDay)) continue
    const at = instantOf(dayNo, rule.at, rule.timeZone)
    if (at > after) return at
  }
  return undefined
}

export const next = (rule: ScheduleRule, after: number): number | undefined => {
  if (rule.kind === 'once') {
    const at = Date.parse(rule.at)
    return at > after ? at : undefined
  }
  if (rule.kind === 'cron') return cronOf(rule).nextRun(new Date(after))?.getTime()
  return nextEvery(rule, after)
}

export const preview = (rule: ScheduleRule, after: number): number[] => {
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

export const describeRule = (rule: ScheduleRule): string => {
  if (rule.kind === 'once') return `${readableTime(Date.parse(rule.at), zoneOf(rule))} に 1 回`
  if (rule.kind === 'cron') return `cron ${rule.expression}（${rule.timeZone}）`
  const names = ['日', '月', '火', '水', '木', '金', '土']
  const step = 'days' in rule.every ? `${rule.every.days} 日ごと` : `${rule.every.weeks} 週ごと`
  const on =
    rule.weekdays === undefined ? '' : `の ${rule.weekdays.map((d) => names[d]).join('・')}`
  return `${step}${on} ${rule.at}（起点 ${rule.anchor}、${rule.timeZone}）`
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
  if (fields.length !== 5) return refuse('cron は分・時・日・月・曜日の 5 欄だけを受け付ける')
  const [minuteField = '', hourField = '', dayField = '', , weekdayField = ''] = fields
  if (!unset(dayField) && !unset(weekdayField)) return refuse('日と曜日は両方を指定できない')
  if (dayField.includes('/')) return refuse('日の欄に /n は使えない')
  if (!stepsDivide(minuteField, 60)) return refuse('分の /n は 60 の約数にする')
  if (!stepsDivide(hourField, 24)) return refuse('時の /n は 24 の約数にする')
  const rule: ScheduleRule = { kind: 'cron', expression: expression.trim(), timeZone }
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

const isInteger = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max

const validateEvery = (field: (key: string) => unknown, timeZone: string): Validation => {
  const every = field('every')
  if (typeof every !== 'object' || every === null) return refuse('every の every は days か weeks')
  const days: unknown = Reflect.get(every, 'days')
  const weeks: unknown = Reflect.get(every, 'weeks')
  if ((days === undefined) === (weeks === undefined))
    return refuse('every は days と weeks のどちらか 1 つだけ')
  const step = days === undefined ? weeks : days
  if (!isInteger(step, 1, 366)) return refuse('every の N は 1 から 366 の整数')
  const at = field('at')
  if (typeof at !== 'string' || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(at))
    return refuse('every の at は HH:MM')
  const anchor = field('anchor')
  if (
    typeof anchor !== 'string' ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(anchor) ||
    new Date(dayNumber(anchor) * day).toISOString().slice(0, 10) !== anchor
  )
    return refuse('every の anchor は実在する日付 YYYY-MM-DD')
  const weekdays = field('weekdays')
  if (weekdays !== undefined && days !== undefined)
    return refuse('weekdays は weeks のときだけ指定できる')
  if (
    weekdays !== undefined &&
    !(Array.isArray(weekdays) && weekdays.length > 0 && weekdays.every((d) => isInteger(d, 0, 6)))
  )
    return refuse('weekdays は 0（日）から 6（土）の整数を 1 つ以上')
  const everyOf = days === undefined ? { weeks: step } : { days: step }
  return {
    ok: true,
    rule: {
      kind: 'every',
      every: everyOf,
      at,
      anchor,
      ...(weekdays !== undefined && {
        weekdays: [...new Set<number>(weekdays)].toSorted((a, b) => a - b),
      }),
      timeZone,
    },
  }
}

export const validate = (input: unknown, now: number, zone: string): Validation => {
  if (typeof input !== 'object' || input === null) return refuse('規則はオブジェクトで渡す')
  const field = (key: string): unknown => Reflect.get(input, key)
  const kind = field('kind')
  if (kind === 'cron') {
    const expression = field('expression')
    if (typeof expression !== 'string') return refuse('cron の式は文字列で渡す')
    return validateCron(expression, zone, now)
  }
  if (kind === 'once') {
    const at = field('at')
    if (typeof at !== 'string' || !/(Z|[+-][0-9]{2}:[0-9]{2})$/.test(at))
      return refuse('once の時刻は時差付きの ISO の日時で渡す')
    const ms = Date.parse(at)
    if (Number.isNaN(ms)) return refuse('once の時刻が読めない')
    if (ms <= now) return refuse('once の時刻が過去')
    return { ok: true, rule: { kind: 'once', at } }
  }
  if (kind === 'every') return validateEvery(field, zone)
  return refuse('規則の種類は once、cron、every のどれか')
}
