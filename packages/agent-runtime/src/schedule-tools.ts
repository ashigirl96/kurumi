import { tool } from '@anthropic-ai/claude-agent-sdk'
import { Effect } from 'effect'
import { z } from 'zod'

import {
  type CheckFailure,
  type CheckJob,
  type CheckVerdict,
  checkNoteHeading,
  failureText,
} from './check-verdict.ts'
import {
  type ScheduleRule,
  absoluteTime,
  hostTimeZone,
  next,
  ruleWords,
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
import { type ConversationId, Summary, type TurnId } from './schema.ts'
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

const summaryDescription =
  'One line for the person, in the language they use, saying what this schedule is for (for example "remind you to stop by the convenience store on the way home"). It is shown on the schedule card, which can appear in other conversations, so write no times, ids or rules in it, no words that depend on where it is read (such as "this thread" or "here"), and no mentions or markup.'

const cardNote =
  'The host attaches a card with the time, the rule and the status of this schedule to your reply to the person. Do not restate the time, the rule, the time zone or the schedule id in your reply, and do not use relative words such as today or tomorrow. The id below is only for your tool calls.'

const reply = (message: string, isError = false) => ({
  ...(isError ? { isError: true as const } : {}),
  content: [{ type: 'text' as const, text: message }],
})

// カードと同じ書き方にし、エージェントが時刻帯の名前や相対の言葉を写さないようにする
const timeOf = (rule: ScheduleRule, at: number, now: number) => absoluteTime(at, zoneOf(rule), now)

const wordsOf = (rule: ScheduleRule, now: number, createdAt = now) => {
  const { when, unworded } = ruleWords(rule, now, createdAt)
  return unworded === undefined ? when : `${when} (${unworded})`
}

const maxScriptBytes = 16 * 1024

const checkDescription =
  "A script that decides, before each occurrence and without an LLM, whether to wake you. It runs in the Connector Sandbox of one Connection as the body of a Code Mode script: call that Connection's actions as functions (find them with describe), and `return` the result. Use exactly one Connection that has a Connector route (not an MCP or CLI route). Call the actions one at a time with `await`; calls in parallel discard the sandbox and fail the check. Return exactly `{ wake: false }` or `{ wake: true, note }`, each with an optional `state` (note is optional, up to 4 KiB, and is given to you as untrusted external data); anything else, including no return, fails the check. `input.since` and `input.now` are ISO times: `now` is the time of this occurrence and `since` is the time of the last occurrence whose check succeeded, or of the registration. To keep a value for the next check, also return `state` (any JSON, up to 4 KiB serialized): it arrives as `input.state`, null until a check returns one. Returning no `state` keeps the previous value and `null` clears it; a failed check keeps the previous value. The `state` the registration trial returns becomes the first value. Writes the rule allows are sent, once per occurrence. A failed check does not wake you. During this registration trial a script runs once with the same rules, but only GET and HEAD are sent: the first write stops the trial as verified up to that point, and a failure refuses the registration with its kind."

const CheckInput = z.object({
  connection: z.string().min(1).max(128).describe('The name of the Connection the script uses'),
  script: z.string().min(1).describe('The Code Mode script body, up to 16 KiB'),
})

const checkFailureHints: Readonly<Partial<Record<CheckFailure['kind'], string>>> = {
  'bad-result':
    'The script must return exactly { wake: false } or { wake: true, note } (note a string of up to 4 KiB). A missing return is a failure.',
  'sandbox-failed':
    'The sandbox was discarded: the script may have called actions in parallel (await each call), or the sandbox failed.',
  timeout: 'The script took longer than 30 seconds.',
  unassigned: 'This Agent has no such Connection assigned.',
  'no-connector':
    'This Connection has no Connector route; a check can use only a Connection with a Connector route.',
  unknown:
    'A request was sent but its result is unknown. The script must not hide this by catching the error.',
}

/** note は上流のデータから作られうるので、写さずに長さだけを返す */
const trialNote = (trial: CheckVerdict) =>
  trial.kind === 'failed'
    ? 'Check trial: verified up to the first write. That write is allowed for an occurrence, and it was not sent.'
    : trial.kind === 'quiet'
      ? 'Check trial returned { wake: false }.'
      : `Check trial returned { wake: true } ${trial.note === undefined ? 'with no note' : `with a note of ${trial.note.length} characters`}.`

const trialFailure = (verdict: Extract<CheckVerdict, { kind: 'failed' }>) => {
  const { failure } = verdict
  const text = failureText(failure)
  const hint = checkFailureHints[failure.kind] ?? ''
  return [
    `The check failed in the registration trial (${text}), so no schedule was registered. ${hint}`.trim(),
    'Fix the script and call schedule_create again.',
    ...(failure.kind === 'threw'
      ? ['The script threw this:', checkNoteHeading, JSON.stringify(failure.message)]
      : []),
  ].join('\n')
}

type ScheduleTurn = {
  readonly turnId: TurnId
  readonly conversationId: ConversationId
  readonly agent: string
  readonly now: () => number
  readonly notifyOutbound: Effect.Effect<void>
  readonly limits: Effect.Effect<ScheduleLimits>
  readonly notifyNotice: Effect.Effect<void>
  readonly runCheck: ((job: CheckJob) => Promise<CheckVerdict>) | undefined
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
      'Create a schedule that wakes you in this conversation at the given times with `request` as the prompt. Only for something the person asked for. It is registered for the person who sent the messages of this turn, and it is refused when the turn has no single sender. A person other than the user can register only in a conversation open to everyone, up to a limit per person, and the schedule expires after a set number of days; the user is told in a DM. Returns the next times in the schedule time zone, and a card with the time, the rule and the status is attached to your reply. Give `check` to wake you only when a script says so.',
      {
        request: z.string().min(1),
        summary: z.string().min(1).max(120).describe(summaryDescription),
        rule: RuleInput.describe(ruleDescription),
        check: CheckInput.optional().describe(checkDescription),
      },
      async ({ request, summary, rule, check }) => {
        const now = turn.now()
        const checked = validate(rule, now, hostTimeZone())
        if (!checked.ok) return reply(checked.reason, true)
        let trial: CheckVerdict | undefined
        if (check) {
          if (Buffer.byteLength(check.script) > maxScriptBytes)
            return reply('The check script is over 16 KiB.', true)
          const first = next(checked.rule, now) ?? now
          const job: CheckJob = {
            owner: { kind: 'trial', turnId: turn.turnId },
            agent: turn.agent,
            connection: check.connection,
            script: check.script,
            input: {
              now: new Date(first).toISOString(),
              since: new Date(now).toISOString(),
              state: null,
            },
          }
          trial = await (
            turn.runCheck?.(job) ??
            Promise.resolve<CheckVerdict>({ kind: 'failed', failure: { kind: 'sandbox-failed' } })
          ).catch((): CheckVerdict => ({ kind: 'failed', failure: { kind: 'sandbox-failed' } }))
          const stoppedAtWrite =
            trial.kind === 'failed' &&
            trial.failure.kind === 'refused' &&
            trial.failure.refusal === 'trial-write'
          if (trial.kind === 'failed' && !stoppedAtWrite) return reply(trialFailure(trial), true)
        }
        const done = await refused(
          Effect.flatMap(turn.limits, (limits) =>
            registerSchedule(
              {
                agent: turn.agent,
                conversationId: turn.conversationId,
                registeredIn: turn.conversationId,
                request,
                summary: Summary(summary),
                rule: checked.rule,
                registrant: who,
                limits,
                ...(check && { check }),
                ...(trial?.kind !== 'failed' &&
                  trial?.state !== undefined && { checkState: trial.state }),
              },
              now,
            ),
          ),
        )
        if ('refusal' in done) return reply(done.refusal, true)
        await turn.run(turn.notifyOutbound)
        await turn.run(turn.notifyNotice)
        const times = done.preview.map((t) => timeOf(checked.rule, t, now)).join(', ')
        return reply(
          `${cardNote}\nRegistered schedule ${done.schedule.id}: ${wordsOf(checked.rule, now)}. Next times: ${times}.${trial ? ` ${trialNote(trial)}` : ''}`,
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
        const now = turn.now()
        return reply(
          JSON.stringify(
            rows.map((r) => ({
              id: r.id,
              state: r.state,
              request: r.request,
              summary: r.summary,
              rule: wordsOf(r.rule, now, r.createdAt.getTime()),
              delivery: r.delivery,
              next: r.nextAt === null ? null : timeOf(r.rule, r.nextAt.getTime(), now),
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
        summary: z.string().min(1).max(120).optional().describe(summaryDescription),
        rule: RuleInput.describe(ruleDescription).optional(),
        delivery: z.enum(['here', 'new-post']).optional(),
        state: z.enum(['active', 'paused']).optional(),
      },
      async ({ id, request, summary, rule, delivery, state }) => {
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
                ...(summary !== undefined && { summary: Summary(summary) }),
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
        return reply(`${cardNote}\nUpdated schedule ${id}.`)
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
        return reply(`${cardNote}\nRemoved schedule ${id}.`)
      },
    ),
  ]
}
