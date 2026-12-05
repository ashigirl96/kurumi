import {
  describeRule,
  hostTimeZone,
  readableTime,
  validate,
  zoneOf,
} from '@kurumi/agent-runtime/schedule/rule'
import {
  type Actor,
  ScheduleRefused,
  extendSchedule,
  getSchedule,
  listOccurrences,
  listSchedules,
  pauseSchedule,
  registerSchedule,
  removeSchedule,
  resetCheckState,
  resumeSchedule,
  setSchedule,
  userActor,
} from '@kurumi/agent-runtime/schedule/store'
import { Summary } from '@kurumi/agent-runtime/schema'
import type { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
import { withDb } from '@kurumi/home/db'
import { UserError, positiveInt } from '@kurumi/home/user-error'
import { type SettingsDb, getAgentScheduleLimits, getSlackUser } from '@kurumi/settings/store'
import { Effect } from 'effect'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { findConversation } from './conversation-lookup.ts'

const text = { kind: 'text' } as const
const occurrencesShown = 20

export const scheduleCommands = {
  'schedule add': {
    words: ['schedule', 'add'],
    args: [],
    options: [
      { name: 'agent', value: text },
      { name: 'conversation', value: text, required: true },
      { name: 'thread', value: text },
      { name: 'request', value: text, required: true },
      { name: 'summary', value: text, required: true },
      // 1 回限りは時差付きの ISO の日時、--every-days と --every-weeks では HH:MM
      { name: 'at', value: text },
      // 分・時・日・月・曜日の 5 欄
      { name: 'cron', value: text },
      { name: 'every-days', value: text },
      { name: 'every-weeks', value: text },
      // --every-days と --every-weeks の起点の日付 YYYY-MM-DD
      { name: 'anchor', value: text },
      // --every-weeks の曜日を mon,wed のようにコンマで区切る（既定は起点の曜日）
      { name: 'weekdays', value: text },
      // 遅れの上限（分）は、既定で繰り返し 1 時間、1 回限り 24 時間
      { name: 'late-limit', value: text },
    ],
    access: 'write',
  },
  'schedule list': {
    words: ['schedule', 'list'],
    args: [],
    options: [{ name: 'agent', value: text }],
    access: 'read',
  },
  'schedule set': {
    words: ['schedule', 'set'],
    args: [{ name: 'id', value: text }],
    options: [
      // 次の回から効く
      { name: 'delivery', value: { kind: 'choice', values: ['here', 'new-post'] } },
      { name: 'request', value: text },
      { name: 'summary', value: text },
      { name: 'late-limit', value: text },
      // 時刻の規則を変えるときは、add と同じ --at・--cron・--every-days・--every-weeks（と --anchor・--weekdays）
      { name: 'at', value: text },
      { name: 'cron', value: text },
      { name: 'every-days', value: text },
      { name: 'every-weeks', value: text },
      { name: 'anchor', value: text },
      { name: 'weekdays', value: text },
    ],
    access: 'write',
  },
  'schedule pause': {
    words: ['schedule', 'pause'],
    args: [{ name: 'id', value: text }],
    options: [],
    access: 'write',
  },
  'schedule resume': {
    words: ['schedule', 'resume'],
    args: [{ name: 'id', value: text }],
    options: [],
    access: 'write',
  },
  'schedule remove': {
    words: ['schedule', 'remove'],
    args: [{ name: 'id', value: text }],
    options: [],
    access: 'write',
  },
  'schedule extend': {
    words: ['schedule', 'extend'],
    args: [{ name: 'id', value: text }],
    // 既定は、予定の Agent の設定の日数
    options: [{ name: 'days', value: text }],
    access: 'write',
  },
  'schedule reset-check': {
    words: ['schedule', 'reset-check'],
    args: [{ name: 'id', value: text }],
    options: [],
    access: 'write',
  },
  'schedule runs': {
    words: ['schedule', 'runs'],
    args: [{ name: 'id', value: text }],
    options: [],
    access: 'read',
  },
  'schedule show': {
    words: ['schedule', 'show'],
    args: [{ name: 'id', value: text }],
    options: [],
    access: 'read',
  },
} as const satisfies Record<string, CommandSpec>

const idOf = (id: string) => positiveInt(id, `${id} is not a schedule id`)

const lateLimitMsOf = (minutes: string | undefined) =>
  minutes === undefined
    ? undefined
    : positiveInt(minutes, '--late-limit is a number of minutes') * 60_000

const refusal = (e: unknown): never => {
  if (e instanceof ScheduleRefused) throw new UserError(e.reason)
  throw e
}

const userOf = (home: string) =>
  withDb(home, getSlackUser).then((id) => {
    if (id === undefined)
      throw new UserError('the user is not set; run `kurumi set --slack-user` first')
    return userActor(id)
  })

const weekdayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

const weekdaysOf = (list: string) =>
  list.split(',').map((name) => {
    const index = weekdayNames.indexOf(name.trim().toLowerCase())
    if (index < 0) throw new UserError(`${name} is not a weekday; use ${weekdayNames.join(',')}`)
    return index
  })

const ruleOptionNames = ['at', 'cron', 'every-days', 'every-weeks', 'anchor', 'weekdays'] as const

type RuleOptions = Partial<Record<(typeof ruleOptionNames)[number], string | undefined>>

const ruleInputOf = (options: RuleOptions) => {
  const { at, cron, 'every-days': days, 'every-weeks': weeks, anchor, weekdays } = options
  const every = days ?? weeks
  const kinds = [every === undefined ? at : undefined, cron, days, weeks].filter(
    (v) => v !== undefined,
  )
  if (kinds.length !== 1)
    throw new UserError('give exactly one of --at, --cron, --every-days and --every-weeks')
  if (every === undefined) {
    if (anchor !== undefined || weekdays !== undefined)
      throw new UserError('--anchor and --weekdays go with --every-days or --every-weeks')
    return cron === undefined ? { kind: 'once', at } : { kind: 'cron', expression: cron }
  }
  if (at === undefined) throw new UserError('--every-days and --every-weeks need --at HH:MM')
  if (anchor === undefined)
    throw new UserError('--every-days and --every-weeks need --anchor YYYY-MM-DD')
  return {
    kind: 'every',
    every: days === undefined ? { weeks: Number(weeks) } : { days: Number(days) },
    at,
    anchor,
    ...(weekdays !== undefined && { weekdays: weekdaysOf(weekdays) }),
  }
}

const rowOf = (outcome: string, inboundOutcome: string | null, checkFailure: string | null) => {
  if (outcome === 'woke') return `woke\t${inboundOutcome ?? 'waiting'}`
  if (outcome === 'late') return 'skipped\tlate'
  if (outcome === 'overlap') return 'skipped\tprevious run still going'
  if (outcome === 'access') return 'skipped\tnot allowed in the conversation'
  if (outcome === 'checking') return 'checking'
  if (outcome === 'quiet') return 'skipped\tthe check said not to wake'
  if (outcome === 'stopped') return 'skipped\tstopped while the check ran'
  if (outcome === 'check-failed')
    return `skipped\tcheck failed${checkFailure === null ? '' : `\t${checkFailure}`}`
  return `skipped\t${outcome}`
}

export const scheduleHandlers = {
  'schedule add': async ({ options, ctx: { deps, home } }) => {
    const summary = options.summary?.trim() ?? ''
    if (summary === '') throw new UserError('--summary is empty')
    const registrant = await userOf(home.path)
    const { agent, conversation } = await findConversation(home.path, options)
    const now = Date.now()
    const checked = validate(ruleInputOf(options), now, hostTimeZone())
    if (!checked.ok) throw new UserError(checked.reason)
    const lateLimitMs = lateLimitMsOf(options['late-limit'])
    const { schedule, preview } = await withDb(
      home.path,
      registerSchedule(
        {
          agent,
          conversationId: conversation.id,
          request: options.request ?? '',
          summary: Summary(summary),
          rule: checked.rule,
          ...(lateLimitMs !== undefined && { lateLimitMs }),
          registrant,
        },
        now,
      ),
    ).catch(refusal)
    deps.out(`added schedule ${schedule.id}`)
    for (const time of preview) deps.out(`next: ${readableTime(time, zoneOf(schedule.rule))}`)
  },
  'schedule list': async ({ options, ctx: { deps, home } }) => {
    const rows = await withDb(
      home.path,
      listSchedules(options.agent === undefined ? {} : { agent: options.agent }),
    )
    for (const r of rows)
      deps.out(
        [
          r.id,
          r.agent,
          r.threadRoot === '' ? r.room : `${r.room}/${r.threadRoot}`,
          r.state + (r.endReason === null ? '' : `(${r.endReason})`),
          describeRule(r.rule),
          r.registrant + (r.registrantIsUser ? ' (user)' : ''),
          r.state !== 'active' || r.nextAt === null
            ? '-'
            : readableTime(r.nextAt.getTime(), zoneOf(r.rule)),
          r.delivery,
          r.expiresAt === null
            ? '-'
            : `expires ${readableTime(r.expiresAt.getTime(), zoneOf(r.rule))}`,
          r.summary,
          r.request,
        ].join('\t'),
      )
  },
  'schedule set': async ({ args: [id = ''], options, ctx: { deps, home } }) => {
    const { delivery, request, summary, 'late-limit': lateLimit } = options
    const ruleGiven = ruleOptionNames.some((name) => options[name] !== undefined)
    if (
      delivery === undefined &&
      request === undefined &&
      summary === undefined &&
      lateLimit === undefined &&
      !ruleGiven
    )
      throw new UserError(
        'give at least one of --delivery, --request, --summary, --late-limit and a time rule (--at, --cron, --every-days, --every-weeks)',
      )
    if (request === '') throw new UserError('--request is empty')
    if (summary === '') throw new UserError('--summary is empty')
    const lateLimitMs = lateLimitMsOf(lateLimit)
    const now = Date.now()
    const checked = ruleGiven ? validate(ruleInputOf(options), now, hostTimeZone()) : undefined
    if (checked && !checked.ok) throw new UserError(checked.reason)
    const changed = await changeOf(home.path, (user) =>
      setSchedule(
        idOf(id),
        user,
        {
          ...((delivery === 'here' || delivery === 'new-post') && { delivery }),
          ...(request !== undefined && { request }),
          ...(summary !== undefined && { summary: Summary(summary) }),
          ...(lateLimitMs !== undefined && { lateLimitMs }),
          ...(checked?.ok && { rule: checked.rule }),
        },
        now,
      ),
    )
    deps.out(changed ? `changed schedule ${id}` : `schedule ${id} is unchanged`)
  },
  'schedule pause': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const changed = await changeOf(home.path, (user) => pauseSchedule(idOf(id), user, Date.now()))
    deps.out(changed ? `paused schedule ${id}` : `schedule ${id} is not active`)
  },
  'schedule resume': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const scheduleId = idOf(id)
    const changed = await changeOf(home.path, (user) =>
      Effect.gen(function* () {
        const { agent } = yield* getSchedule(scheduleId)
        const limits = yield* getAgentScheduleLimits(agent)
        return yield* resumeSchedule(scheduleId, user, Date.now(), limits)
      }),
    )
    deps.out(changed ? `resumed schedule ${id}` : `schedule ${id} is not paused`)
  },
  'schedule remove': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const changed = await changeOf(home.path, (user) => removeSchedule(idOf(id), user, Date.now()))
    deps.out(changed ? `removed schedule ${id}` : `schedule ${id} is already removed`)
  },
  'schedule extend': async ({ args: [id = ''], options, ctx: { deps, home } }) => {
    const days =
      options.days === undefined
        ? undefined
        : positiveInt(options.days, '--days is a number of days')
    const scheduleId = idOf(id)
    const extended = await changeOf(home.path, (user) =>
      Effect.gen(function* () {
        const { agent } = yield* getSchedule(scheduleId)
        const limits = yield* getAgentScheduleLimits(agent)
        return yield* extendSchedule(
          scheduleId,
          user,
          { days: days ?? limits.days, limit: limits.active },
          Date.now(),
        )
      }),
    )
    deps.out(extended ? `extended schedule ${id}` : `schedule ${id} is unchanged`)
  },
  'schedule reset-check': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const cleared = await changeOf(home.path, (user) => resetCheckState(idOf(id), user))
    deps.out(
      cleared ? `reset the check state of schedule ${id}` : `schedule ${id} has no check state`,
    )
  },
  'schedule runs': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const { schedule, rows } = await occurrencesOf(home.path, idOf(id))
    printRuns(deps.out, schedule, rows)
  },
  'schedule show': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const { schedule, rows } = await occurrencesOf(home.path, idOf(id))
    deps.out(`schedule ${schedule.id}\t${schedule.state}\t${schedule.request}`)
    deps.out(`summary\t${schedule.summary}`)
    if (schedule.check === null) deps.out('check\tnone')
    else {
      deps.out(`check\tConnection ${schedule.check.connection}`)
      for (const line of schedule.check.script.split('\n')) deps.out(`  ${line}`)
      deps.out(
        `check state\t${schedule.checkState == null ? 'none' : JSON.stringify(schedule.checkState)}`,
      )
    }
    printRuns(deps.out, schedule, rows)
  },
} satisfies Record<string, Handler>

const occurrencesOf = (home: string, scheduleId: number) =>
  withDb(
    home,
    Effect.all({
      schedule: getSchedule(scheduleId),
      rows: listOccurrences(scheduleId, occurrencesShown),
    }),
  ).catch(refusal)

const printRuns = (
  out: (line: string) => void,
  schedule: Awaited<ReturnType<typeof occurrencesOf>>['schedule'],
  rows: Awaited<ReturnType<typeof occurrencesOf>>['rows'],
) => {
  const zone = zoneOf(schedule.rule)
  for (const r of rows)
    out(
      `${readableTime(r.scheduledAt.getTime(), zone)}\t${rowOf(r.outcome, r.inboundOutcome, r.checkFailure)}`,
    )
}

const changeOf = async <E>(
  home: string,
  change: (user: Actor) => Effect.Effect<boolean, E, SettingsDb | AgentRuntimeDb>,
) => {
  const user = await userOf(home)
  return withDb(home, change(user)).catch(refusal)
}
