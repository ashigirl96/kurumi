import { describeRule, hostTimeZone, validate } from '@kurumi/agent-runtime/schedule-rule'
import {
  ScheduleRefused,
  listOccurrences,
  listSchedules,
  pauseSchedule,
  registerSchedule,
  removeSchedule,
  resumeSchedule,
  setSchedule,
} from '@kurumi/agent-runtime/schedule-store'
import { getSlackUser } from '@kurumi/settings/store'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { findConversation } from './conversation-lookup.ts'
import { withDb } from './home-db.ts'
import { UserError } from './user-error.ts'

const text = { kind: 'text' } as const
const runsShown = 20

export const scheduleCommands = {
  'schedule add': {
    words: ['schedule', 'add'],
    args: [],
    options: [
      { name: 'agent', value: text },
      { name: 'conversation', value: text, required: true },
      { name: 'thread', value: text },
      { name: 'request', value: text, required: true },
      // 時差付きの ISO の日時。1 回だけ流す
      { name: 'at', value: text },
      // 分・時・日・月・曜日の 5 欄
      { name: 'cron', value: text },
      // 遅れの上限（分）。既定は繰り返し 1 時間、1 回限り 24 時間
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
      { name: 'late-limit', value: text },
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
  'schedule runs': {
    words: ['schedule', 'runs'],
    args: [{ name: 'id', value: text }],
    options: [],
    access: 'read',
  },
} as const satisfies Record<string, CommandSpec>

const idOf = (id: string) => {
  if (!/^[1-9][0-9]*$/.test(id)) throw new UserError(`${id} is not a schedule id`)
  return Number(id)
}

const refusal = (e: unknown): never => {
  if (e instanceof ScheduleRefused) throw new UserError(e.reason)
  throw e
}

const userOf = (home: string) =>
  withDb(home, getSlackUser).then((id) => {
    if (id === undefined)
      throw new UserError('the user is not set; run `kurumi set --slack-user` first')
    return { id, name: null, isUser: true } as const
  })

const rowOf = (outcome: string, inboundOutcome: string | null) => {
  if (outcome === 'woke') return `woke\t${inboundOutcome ?? 'waiting'}`
  if (outcome === 'late') return 'skipped\tlate'
  if (outcome === 'overlap') return 'skipped\tprevious run still going'
  if (outcome === 'access') return 'skipped\tnot allowed in the conversation'
  return `skipped\t${outcome}`
}

export const scheduleHandlers = {
  'schedule add': async ({ options, ctx: { deps, home } }) => {
    const registrant = await userOf(home.path)
    const { agent, conversation } = await findConversation(home.path, options)
    const { at, cron, 'late-limit': lateLimit } = options
    if ((at === undefined) === (cron === undefined))
      throw new UserError('give exactly one of --at and --cron')
    const now = Date.now()
    const checked = validate(
      at === undefined ? { kind: 'cron', expression: cron } : { kind: 'once', at },
      now,
      hostTimeZone(),
    )
    if (!checked.ok) throw new UserError(checked.reason)
    if (lateLimit !== undefined && !/^[1-9][0-9]*$/.test(lateLimit))
      throw new UserError('--late-limit is a number of minutes')
    const { schedule, preview } = await withDb(
      home.path,
      registerSchedule(
        {
          agent,
          conversationId: conversation.id,
          request: options.request ?? '',
          rule: checked.rule,
          ...(lateLimit !== undefined && { lateLimitMs: Number(lateLimit) * 60_000 }),
          registrant,
        },
        now,
      ),
    ).catch(refusal)
    deps.out(`added schedule ${schedule.id}`)
    for (const time of preview) deps.out(`next: ${new Date(time).toISOString()}`)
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
          r.nextAt?.toISOString() ?? '-',
          r.delivery,
          r.request,
        ].join('\t'),
      )
  },
  'schedule set': async ({ args: [id = ''], options, ctx: { deps, home } }) => {
    const { delivery, request, 'late-limit': lateLimit } = options
    if (delivery === undefined && request === undefined && lateLimit === undefined)
      throw new UserError('give at least one of --delivery, --request and --late-limit')
    if (request === '') throw new UserError('--request is empty')
    if (lateLimit !== undefined && !/^[1-9][0-9]*$/.test(lateLimit))
      throw new UserError('--late-limit is a number of minutes')
    const changed = await changeOf(home.path, (user) =>
      setSchedule(idOf(id), user, {
        ...(delivery !== undefined && { delivery: delivery as 'here' | 'new-post' }),
        ...(request !== undefined && { request }),
        ...(lateLimit !== undefined && { lateLimitMs: Number(lateLimit) * 60_000 }),
      }),
    )
    deps.out(changed ? `changed schedule ${id}` : `schedule ${id} is unchanged`)
  },
  'schedule pause': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const changed = await changeOf(home.path, (user) => pauseSchedule(idOf(id), user, Date.now()))
    deps.out(changed ? `paused schedule ${id}` : `schedule ${id} is not active`)
  },
  'schedule resume': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const changed = await changeOf(home.path, (user) => resumeSchedule(idOf(id), user, Date.now()))
    deps.out(changed ? `resumed schedule ${id}` : `schedule ${id} is not paused`)
  },
  'schedule remove': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const changed = await changeOf(home.path, (user) => removeSchedule(idOf(id), user, Date.now()))
    deps.out(changed ? `removed schedule ${id}` : `schedule ${id} is already removed`)
  },
  'schedule runs': async ({ args: [id = ''], ctx: { deps, home } }) => {
    const rows = await withDb(home.path, listOccurrences(idOf(id), runsShown))
    for (const r of rows)
      deps.out(`${r.scheduledAt.toISOString()}\t${rowOf(r.outcome, r.inboundOutcome)}`)
  },
} satisfies Record<string, Handler>

const changeOf = async (
  home: string,
  change: (user: Awaited<ReturnType<typeof userOf>>) => ReturnType<typeof pauseSchedule>,
) => {
  const user = await userOf(home)
  return withDb(home, change(user)).catch(refusal)
}
