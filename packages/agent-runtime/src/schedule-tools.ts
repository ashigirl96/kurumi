import { tool } from '@anthropic-ai/claude-agent-sdk'
import { Effect } from 'effect'
import { z } from 'zod'

import {
  type ScheduleRule,
  describeRule,
  hostTimeZone,
  readableTime,
  validate,
  zoneOf,
} from './schedule-rule.ts'
import {
  ScheduleRefused,
  type ScheduleLimits,
  listSchedulesForTurn,
  pauseSchedule,
  registerSchedule,
  removeSchedule,
  resumeSchedule,
  setSchedule,
} from './schedule-store.ts'
import type { ConversationId, TurnId } from './schema.ts'
import type { AgentRuntimeDb } from './store.ts'

const RuleInput = z.object({
  kind: z.enum(['once', 'cron', 'every']),
  at: z
    .string()
    .optional()
    .describe(
      'once: ISO datetime with a UTC offset. every: HH:MM wall clock in the host time zone',
    ),
  expression: z.string().optional().describe('cron: five fields, minute hour day month weekday'),
  every: z
    .object({ days: z.number().int().optional(), weeks: z.number().int().optional() })
    .optional()
    .describe('every: exactly one of days or weeks'),
  anchor: z.string().optional().describe('every: a date YYYY-MM-DD that the series counts from'),
  weekdays: z
    .array(z.number().int())
    .optional()
    .describe('every weeks: 0 (Sunday) to 6 (Saturday)'),
})

const ruleDescription =
  'When it runs. Use exactly the timing the user asked for. If it cannot be expressed here, refuse and tell the user instead of registering a nearby rule.'

const reply = (message: string, isError = false) => ({
  ...(isError ? { isError: true as const } : {}),
  content: [{ type: 'text' as const, text: message }],
})

const timesOf = (rule: ScheduleRule, times: readonly number[]) =>
  times.map((t) => readableTime(t, zoneOf(rule))).join(', ')

type ScheduleTurn = {
  readonly turnId: TurnId
  readonly conversationId: ConversationId
  readonly agent: string
  readonly now: () => number
  readonly notifyOutbound: Effect.Effect<void>
  readonly limits: Effect.Effect<ScheduleLimits>
  readonly notifyNotice: Effect.Effect<void>
  readonly run: <A, E>(effect: Effect.Effect<A, E, AgentRuntimeDb>) => Promise<A>
}

export const scheduleTools = (turn: ScheduleTurn) => {
  const refused = <A, E>(effect: Effect.Effect<A, E | ScheduleRefused, AgentRuntimeDb>) =>
    turn.run(
      effect.pipe(
        Effect.map((value): A | { refusal: string } => value),
        Effect.catchIf(
          (e): e is ScheduleRefused => e instanceof ScheduleRefused,
          (e) => Effect.succeed({ refusal: e.reason }),
        ),
      ),
    )
  const who = { turnId: turn.turnId }
  return [
    tool(
      'schedule_create',
      'Create a schedule that wakes you in this conversation at the given times with `request` as the prompt. Only for something the person asked for. It is registered for the person who sent the messages of this turn, and it is refused when the turn has no single sender. A person other than the user can register only in a conversation open to everyone, up to a limit per person, and the schedule expires after a set number of days; the user is told in a DM. Returns the next times in the schedule time zone.',
      { request: z.string().min(1), rule: RuleInput.describe(ruleDescription) },
      async ({ request, rule }) => {
        const now = turn.now()
        const checked = validate(rule, now, hostTimeZone())
        if (!checked.ok) return reply(checked.reason, true)
        const done = await refused(
          Effect.flatMap(turn.limits, (limits) =>
            registerSchedule(
              {
                agent: turn.agent,
                conversationId: turn.conversationId,
                registeredIn: turn.conversationId,
                request,
                rule: checked.rule,
                registrant: who,
                limits,
              },
              now,
            ),
          ),
        )
        if ('refusal' in done) return reply(done.refusal, true)
        await turn.run(turn.notifyOutbound)
        await turn.run(turn.notifyNotice)
        return reply(
          `Registered schedule ${done.schedule.id} (${describeRule(checked.rule)}). Next times: ${timesOf(checked.rule, done.preview)}`,
        )
      },
      { alwaysLoad: true },
    ),
    tool(
      'schedule_list',
      'List the active and paused schedules you can see: all of them for the user, only your own requests for anyone else.',
      {},
      async () => {
        const rows = await refused(listSchedulesForTurn(turn.turnId))
        if ('refusal' in rows) return reply(rows.refusal, true)
        return reply(
          JSON.stringify(
            rows.map((r) => ({
              id: r.id,
              state: r.state,
              request: r.request,
              rule: describeRule(r.rule),
              delivery: r.delivery,
              next: r.nextAt === null ? null : readableTime(r.nextAt.getTime(), zoneOf(r.rule)),
            })),
          ),
        )
      },
    ),
    tool(
      'schedule_set',
      'Change a schedule: its request, its timing, how it is delivered (here in the thread, or as a new post in the main stream), or pause and resume it. Only the user may do this.',
      {
        id: z.number().int(),
        request: z.string().min(1).optional(),
        rule: RuleInput.describe(ruleDescription).optional(),
        delivery: z.enum(['here', 'new-post']).optional(),
        state: z.enum(['active', 'paused']).optional(),
      },
      async ({ id, request, rule, delivery, state }) => {
        const now = turn.now()
        const checked = rule === undefined ? undefined : validate(rule, now, hostTimeZone())
        if (checked && !checked.ok) return reply(checked.reason, true)
        const done = await refused(
          Effect.gen(function* () {
            yield* setSchedule(
              id,
              who,
              {
                ...(request !== undefined && { request }),
                ...(delivery !== undefined && { delivery }),
                ...(checked?.ok && { rule: checked.rule }),
              },
              now,
            )
            if (state === 'paused') yield* pauseSchedule(id, who, now)
            if (state === 'active') yield* resumeSchedule(id, who, now, yield* turn.limits)
          }),
        )
        if (done && 'refusal' in done) return reply(done.refusal, true)
        await turn.run(turn.notifyOutbound)
        return reply(`Updated schedule ${id}.`)
      },
    ),
    tool(
      'schedule_remove',
      'Remove a schedule. The user may remove any schedule, anyone else only the ones they registered.',
      { id: z.number().int() },
      async ({ id }) => {
        const done = await refused(removeSchedule(id, who, turn.now()))
        if (typeof done === 'object' && 'refusal' in done) return reply(done.refusal, true)
        await turn.run(turn.notifyOutbound)
        return reply(`Removed schedule ${id}.`)
      },
    ),
  ]
}
