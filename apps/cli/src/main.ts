#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { templates } from '@kurumi/connections/model'
import {
  describeRule,
  formatScheduleTime,
  HostApi,
  hostTokenPath,
  kurumiHome,
  type Message,
  type Occurrence,
  type Request as HostRequest,
  type RequestStatus,
  type Run,
  type Schedule as HostSchedule,
  type ScheduleRuleInput,
  sessionBusyMessage,
  decodeShellServerFrame,
  encodeShellClientFrame,
  type SessionBusy,
  type AgentNotFound,
  type SessionNotFound,
  type ShellRejected,
  shellUrl,
} from '@kurumi/host-api'
import {
  Config,
  Console,
  Context,
  Data,
  Duration,
  Effect,
  flow,
  Layer,
  Match,
  Option,
  Schedule,
} from 'effect'
import { Argument, Command, Flag } from 'effect/cli'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

class HostTokenMissing extends Data.TaggedError('HostTokenMissing')<{ readonly path: string }> {}

class HostEndpoint extends Context.Service<
  HostEndpoint,
  { readonly baseUrl: string; readonly token: string }
>()('kurumi/cli/HostEndpoint') {
  static readonly layer = Layer.effect(
    HostEndpoint,
    Effect.gen(function* () {
      const baseUrl = yield* Config.String('KURUMI_HOST_URL').pipe(
        Config.withDefault('http://127.0.0.1:7420'),
      )
      const path = hostTokenPath(kurumiHome(process.env, homedir()))
      const token = yield* Effect.try({
        try: () => readFileSync(path, 'utf8').trim(),
        catch: () => new HostTokenMissing({ path }),
      })
      return { baseUrl, token }
    }),
  )
}

class Host extends Context.Service<Host, HttpApiClient.ForApi<typeof HostApi>>()(
  'kurumi/cli/Host',
) {
  static readonly layer = Layer.effect(
    Host,
    Effect.gen(function* () {
      const { baseUrl, token } = yield* HostEndpoint
      return yield* HttpApiClient.make(HostApi, {
        baseUrl,
        transformClient: HttpClient.mapRequest(flow(HttpClientRequest.bearerToken(token))),
      })
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer), Layer.provideMerge(HostEndpoint.layer))
}

type ShellEnd =
  | { readonly _tag: 'exited'; readonly code: number }
  | {
      readonly _tag: 'refused'
      readonly error: SessionNotFound | SessionBusy | AgentNotFound | ShellRejected
    }
  | { readonly _tag: 'closed' }

const attachShell = (
  { baseUrl, token }: { readonly baseUrl: string; readonly token: string },
  {
    sessionId,
    agent,
  }: { readonly sessionId: string | undefined; readonly agent: string | undefined },
) =>
  new Promise<ShellEnd>((resolve, reject) => {
    const ws = new WebSocket(
      shellUrl(baseUrl, {
        sessionId,
        agent,
        columns: process.stdout.columns,
        rows: process.stdout.rows,
      }),
      { headers: { authorization: `Bearer ${token}` } },
    )
    ws.binaryType = 'arraybuffer'
    let end: ShellEnd | undefined
    const onInput = (bytes: Uint8Array) => ws.send(bytes)
    const onResize = () =>
      ws.send(
        encodeShellClientFrame({
          _tag: 'resize',
          columns: process.stdout.columns,
          rows: process.stdout.rows,
        }),
      )
    const hangUp = () => ws.close()
    const signals = ['SIGHUP', 'SIGTERM'] as const
    const restore = () => {
      process.stdin.off('data', onInput)
      process.stdout.off('resize', onResize)
      for (const signal of signals) process.off(signal, hangUp)
      if (process.stdin.isTTY) process.stdin.setRawMode(false)
      process.stdin.pause()
    }
    process.once('exit', restore)
    ws.addEventListener('message', (e) => {
      if (typeof e.data !== 'string') {
        process.stdout.write(new Uint8Array(e.data))
        return
      }
      const frame = decodeShellServerFrame(e.data)
      if (frame._tag === 'opened') {
        process.stdin.setRawMode(true)
        process.stdin.on('data', onInput)
        process.stdout.on('resize', onResize)
        for (const signal of signals) process.once(signal, hangUp)
      } else end = frame._tag === 'exited' ? frame : { _tag: 'refused', error: frame }
    })
    ws.addEventListener('close', () => {
      restore()
      resolve(end ?? { _tag: 'closed' })
    })
    ws.addEventListener('error', () => {
      restore()
      reject(new Error('the connection to the Host failed'))
    })
  })

class Usage extends Data.TaggedError('Usage')<{ readonly message: string }> {}

const fail = (message: string) =>
  Console.error(`kurumi: ${message}`).pipe(
    Effect.andThen(Effect.sync(() => (process.exitCode = 1))),
  )

const printRun = (run: Run) =>
  Console.log(
    `${run.id}\t${run.status._tag}\t${new Date(run.startedAt).toISOString()}\t${run.replies.length} replies${run.occurrence === undefined ? '' : `\toccurrence ${run.occurrence.id} of schedule ${run.occurrence.scheduleId}`}`,
  )

const oneLine = (text: string) => text.replaceAll(/\s+/g, ' ')

const statusText = (status: RequestStatus) =>
  Match.valueTags(status, {
    pending: (s) => (s.scheduled ? 'pending' : 'pending (no run is scheduled)'),
    delivered: (s) => `handed to run ${s.runId} (the agent may not have read it yet)`,
    answered: (s) => `answered by reply ${s.replyId}`,
    unanswered: () => 'unanswered',
  })

const originText = ({ origin: o }: HostRequest) =>
  o._tag === 'user'
    ? ''
    : `, from schedule ${o.scheduleName} (${o.scheduleId}) scheduled for ${new Date(o.scheduledAt).toISOString()}${o.scheduleRemoved ? ', which was removed' : ''}`

const messageLine = (m: Message) =>
  Match.valueTags(m, {
    request: (r) => `${r.id}\t${statusText(r.status)}${originText(r)}\t${oneLine(r.text)}`,
    reply: (r) =>
      `${r.id}\t${r.ok ? 'reply' : `failed reply (${r.error ?? 'unknown'})`} to ${r.requestIds.join(', ')}\t${oneLine(r.text)}`,
    remark: (r) => `${r.id}\tremark from run ${r.runId}\t${oneLine(r.text)}`,
  })

const runEnd = (status: Run['status']) =>
  status._tag === 'interrupted' ? `interrupted by the ${status.by}` : status._tag

const printOccurrence = (rule: HostSchedule['rule'], o: Occurrence) =>
  Console.log(
    `occurrence\t${formatScheduleTime(rule, o.scheduledAt)}\t${o.id}\t${
      o.outcome._tag === 'skipped'
        ? `skipped (${o.outcome.reason})`
        : `started\trun ${o.outcome.run?.id ?? '-'}\tsession ${o.outcome.run?.sessionId ?? '-'}\t${o.outcome.run === undefined ? '-' : runEnd(o.outcome.run.status)}`
    }`,
  )

const printSchedule = Effect.fn(function* (s: HostSchedule) {
  yield* Console.log(`id\t${s.id}`)
  yield* Console.log(`name\t${oneLine(s.name)}`)
  yield* Console.log(`agent\t${s.agent}`)
  yield* Console.log(`status\t${s.status}`)
  yield* Console.log(`rule\t${describeRule(s.rule)}`)
  yield* Console.log(`prompt\t${oneLine(s.prompt)}`)
  yield* Console.log(`max lateness\t${Duration.format(Duration.millis(s.maxLatenessMs))}`)
  for (const t of s.next) yield* Console.log(`next\t${formatScheduleTime(s.rule, t)}`)
  if (s.next.length === 0) yield* Console.log('next\t-')
  yield* Console.log(`created\t${new Date(s.createdAt).toISOString()}`)
})

const ruleFlags = {
  once: Flag.String('once').pipe(
    Flag.withDescription('Run once at this time, ISO with an offset: 2026-12-05T09:00:00+09:00'),
    Flag.optional,
  ),
  cron: Flag.String('cron').pipe(
    Flag.withDescription('Run by this cron expression of 5 fields: "0 9 * * 1-5"'),
    Flag.optional,
  ),
  everyDays: Flag.Int('every-days').pipe(
    Flag.withDescription('Run every N days, counted from --anchor (1 to 366)'),
    Flag.optional,
  ),
  everyWeeks: Flag.Int('every-weeks').pipe(
    Flag.withDescription('Run every N weeks, counted from the week of --anchor (1 to 366)'),
    Flag.optional,
  ),
  time: Flag.String('time').pipe(
    Flag.withDescription('Time of day for --every-days and --every-weeks, HH:MM'),
    Flag.optional,
  ),
  anchor: Flag.String('anchor').pipe(
    Flag.withDescription('First day for --every-days and --every-weeks, YYYY-MM-DD'),
    Flag.optional,
  ),
  weekdays: Flag.String('weekdays').pipe(
    Flag.withDescription('Days of the week for --every-weeks, 0 (Sunday) to 6: 1,3'),
    Flag.optional,
  ),
  timeZone: Flag.String('time-zone').pipe(
    Flag.withDescription('IANA time zone of --cron and --every-* (default: the Host time zone)'),
    Flag.optional,
  ),
}

const maxLatenessFlag = Flag.Int('max-lateness-minutes').pipe(
  Flag.withDescription(
    'Do not start a Run later than this after the scheduled time (default: 1440 for --once, 60 otherwise)',
  ),
  Flag.optional,
)

const chooseRule = 'choose the rule with --once, --cron, --every-days or --every-weeks'

type RuleFlags = {
  readonly once: Option.Option<string>
  readonly cron: Option.Option<string>
  readonly everyDays: Option.Option<number>
  readonly everyWeeks: Option.Option<number>
  readonly time: Option.Option<string>
  readonly anchor: Option.Option<string>
  readonly weekdays: Option.Option<string>
  readonly timeZone: Option.Option<string>
}

const given = (...flags: Option.Option<unknown>[]) => flags.filter(Option.isSome).length

const ruleOf = Effect.fn(function* (f: RuleFlags) {
  const kinds = given(f.once, f.cron, f.everyDays, f.everyWeeks)
  if (kinds > 1) return yield* new Usage({ message: `give only one rule: ${chooseRule}` })
  if (kinds === 0) {
    if (given(f.time, f.anchor, f.weekdays, f.timeZone) > 0)
      return yield* new Usage({ message: chooseRule })
    return undefined
  }
  const timeZone = Option.getOrUndefined(f.timeZone)
  if (Option.isSome(f.once)) return { kind: 'once', at: f.once.value } satisfies ScheduleRuleInput
  if (Option.isSome(f.cron))
    return { kind: 'cron', expression: f.cron.value, timeZone } satisfies ScheduleRuleInput
  if (Option.isNone(f.time) || Option.isNone(f.anchor))
    return yield* new Usage({ message: '--every-days and --every-weeks need --time and --anchor' })
  return {
    kind: 'every',
    every: { days: Option.getOrUndefined(f.everyDays), weeks: Option.getOrUndefined(f.everyWeeks) },
    at: f.time.value,
    anchor: f.anchor.value,
    weekdays: Option.getOrUndefined(f.weekdays)?.split(',').map(Number),
    timeZone,
  } satisfies ScheduleRuleInput
})

const agentFlag = (description: string) =>
  Flag.String('agent').pipe(Flag.withDescription(description), Flag.optional)

const agents = Command.make('agent').pipe(
  Command.withDescription('Manage Agents'),
  Command.withSubcommands([
    Command.make(
      'list',
      {},
      Effect.fn(function* () {
        for (const a of yield* (yield* Host).agents.list())
          yield* Console.log(
            `${a.name}\t${a.default ? 'default' : '-'}\t${new Date(a.createdAt).toISOString()}`,
          )
      }),
    ).pipe(Command.withDescription('List Agents, marking the Default Agent')),
    Command.make(
      'create',
      {
        name: Argument.String('name').pipe(
          Argument.withDescription('Name of the Agent; it cannot be changed'),
        ),
      },
      Effect.fn(function* ({ name }) {
        const created = yield* (yield* Host).agents.create({ payload: { name } })
        yield* Console.log(`created ${created.name}`)
      }),
    ).pipe(
      Command.withDescription(
        'Create an Agent with no Grant. It cannot start a Run until it has a Grant for a Connection to the model API',
      ),
    ),
    Command.make(
      'default',
      { name: Argument.String('name').pipe(Argument.withDescription('Agent to make the default')) },
      Effect.fn(function* ({ name }) {
        const chosen = yield* (yield* Host).agents.setDefault({ payload: { name } })
        yield* Console.log(`default Agent is ${chosen.name}`)
      }),
    ).pipe(Command.withDescription('Make an Agent the Default Agent, used when no Agent is given')),
    Command.make(
      'delete',
      { name: Argument.String('name').pipe(Argument.withDescription('Agent to delete')) },
      Effect.fn(function* ({ name }) {
        yield* (yield* Host).agents.remove({ params: { name } })
        yield* Console.log(`deleted ${name}`)
      }),
    ).pipe(
      Command.withDescription(
        'Delete an Agent with its Agent Home, Sessions, Schedules and Grants. Refused for the Default Agent and for an Agent with a Run or Shell running or preparing. The name can be used again once it returns',
      ),
    ),
  ]),
)

const status = Command.make(
  'status',
  {},
  Effect.fn(function* () {
    const s = yield* (yield* Host).status()
    yield* Console.log(`home\t${s.home}`)
    yield* Console.log(`pid\t${s.pid}`)
    yield* Console.log(`started\t${new Date(s.startedAt).toISOString()}`)
    yield* Console.log(`running runs\t${s.runningRuns}`)
    yield* Console.log(`leftover sandboxes\t${s.leftoverSandboxes}`)
  }),
).pipe(Command.withDescription('Show the state of the Host'))

const connection = Command.make('connection').pipe(
  Command.withDescription('Manage Connections'),
  Command.withSubcommands([
    Command.make(
      'list',
      {},
      Effect.fn(function* () {
        for (const c of yield* (yield* Host).connections.list())
          yield* Console.log(
            `${c.name}\t${c.destinations.map((d) => `${d.host}:${d.port}`).join(' ')}\t${c.plugin?.name ?? '-'}`,
          )
      }),
    ).pipe(
      Command.withDescription(
        'List Connections with destinations and Plugin. A Connection is used by an Agent only once it has a Grant',
      ),
    ),
    Command.make(
      'templates',
      {},
      Effect.fn(function* () {
        for (const t of yield* (yield* Host).connections.templates())
          yield* Console.log(
            `${t.name}\t${t.destinations.map((d) => `${d.host}:${d.port}`).join(' ')}\t${t.plugin ?? '-'}`,
          )
      }),
    ).pipe(Command.withDescription('List the Templates a Connection can be made from')),
    Command.make(
      'add',
      {
        template: Argument.Literals('template', Object.keys(templates)).pipe(
          Argument.withDescription('Template to make the Connection from'),
        ),
        name: Flag.String('name').pipe(
          Flag.withDescription('Name of the Connection (default: the template)'),
          Flag.optional,
        ),
      },
      Effect.fn(function* ({ template, name }) {
        // 秘密は argv に載せない（ps に見える）
        const secret = (yield* Effect.promise(() => Bun.stdin.text())).trim()
        const added = yield* (yield* Host).connections.add({
          payload: { template, name: Option.getOrUndefined(name), secret },
        })
        yield* Console.log(`added ${added.name}`)
      }),
    ).pipe(
      Command.withDescription(
        'Add a Connection, reading the secret from stdin. This grants nothing; use `kurumi grant add`',
      ),
    ),
    Command.make(
      'remove',
      { name: Argument.String('name').pipe(Argument.withDescription('Connection to remove')) },
      Effect.fn(function* ({ name }) {
        yield* (yield* Host).connections.remove({ params: { name } })
        yield* Console.log(`removed ${name}`)
      }),
    ).pipe(Command.withDescription('Remove a Connection and its Grants')),
    Command.make(
      'replace',
      {
        name: Argument.String('name').pipe(
          Argument.withDescription('Connection whose Credential to replace'),
        ),
      },
      Effect.fn(function* ({ name }) {
        const secret = (yield* Effect.promise(() => Bun.stdin.text())).trim()
        yield* (yield* Host).connections.replaceCredential({
          params: { name },
          payload: { secret },
        })
        yield* Console.log(`replaced the credential of ${name}`)
      }),
    ).pipe(
      Command.withDescription(
        'Replace the Credential of a Connection, reading the new secret from stdin. Its name, destinations and Grants stay. Runs and Shells of every Agent holding a Grant stop',
      ),
    ),
  ]),
)

const grant = Command.make('grant').pipe(
  Command.withDescription('Manage which Connections the Agent may use'),
  Command.withSubcommands([
    Command.make(
      'list',
      { agent: agentFlag('Agent whose Grants to list (default: the Default Agent)') },
      Effect.fn(function* ({ agent }) {
        for (const g of yield* (yield* Host).grants.list({
          query: { agent: Option.getOrUndefined(agent) },
        }))
          yield* Console.log(
            `${g.connection}\t${g.destinations.map((d) => `${d.host}:${d.port}`).join(' ')}\t${g.plugin === undefined ? '-' : g.plugin.enabled ? g.plugin.name : `${g.plugin.name} (disabled)`}`,
          )
      }),
    ).pipe(Command.withDescription('List the Grants with destinations and Plugin')),
    Command.make(
      'add',
      {
        target: Argument.String('connection').pipe(
          Argument.withDescription('Connection the Agent may use'),
        ),
        agent: agentFlag('Agent to grant (default: the Default Agent)'),
      },
      Effect.fn(function* ({ target, agent }) {
        yield* (yield* Host).grants.add({
          payload: { connection: target, agent: Option.getOrUndefined(agent) },
        })
        yield* Console.log(`granted ${target}`)
      }),
    ).pipe(
      Command.withDescription(
        'Let the Agent use a Connection. Its Plugin starts enabled. Runs already started keep what they were given',
      ),
    ),
    Command.make(
      'remove',
      {
        target: Argument.String('connection').pipe(
          Argument.withDescription('Connection the Agent may no longer use'),
        ),
        agent: agentFlag('Agent whose Grant to remove (default: the Default Agent)'),
      },
      Effect.fn(function* ({ target, agent }) {
        yield* (yield* Host).grants.remove({
          params: { connection: target },
          query: { agent: Option.getOrUndefined(agent) },
        })
        yield* Console.log(`removed the Grant of ${target}`)
      }),
    ).pipe(
      Command.withDescription(
        'Remove a Grant. Runs and Shells of the Agent, including ones preparing, stop before this returns',
      ),
    ),
    Command.make('plugin').pipe(
      Command.withDescription(
        'Choose whether a Grant offers its Connection Plugin to the Agent. A disabled Plugin still lets the Agent use the Credential',
      ),
      Command.withSubcommands(
        [true, false].map((enabled) =>
          Command.make(
            enabled ? 'enable' : 'disable',
            {
              target: Argument.String('connection').pipe(
                Argument.withDescription('Connection whose Plugin to switch'),
              ),
              agent: agentFlag('Agent whose Grant to change (default: the Default Agent)'),
            },
            Effect.fn(function* ({ target, agent }) {
              const updated = yield* (yield* Host).grants.setPluginEnabled({
                params: { connection: target },
                payload: { enabled, agent: Option.getOrUndefined(agent) },
              })
              yield* Console.log(
                `${enabled ? 'enabled' : 'disabled'} plugin ${updated.plugin?.name} of ${target}`,
              )
            }),
          ).pipe(
            Command.withDescription(
              enabled
                ? "Offer the Connection's Plugin to the Agent"
                : "Stop offering the Connection's Plugin to the Agent (the Credential stays usable)",
            ),
          ),
        ),
      ),
    ),
  ]),
)

const action = Command.make('action').pipe(
  Command.withDescription('Observe the Actions Agents can call'),
  Command.withSubcommands([
    Command.make(
      'list',
      { agent: agentFlag('Agent whose Actions to list (default: the Default Agent)') },
      Effect.fn(function* ({ agent }) {
        for (const a of yield* (yield* Host).actions.list({
          query: { agent: Option.getOrUndefined(agent) },
        }))
          yield* Console.log(`${a.plugin}\t${a.action}\t${a.access}\t${a.description}`)
      }),
    ).pipe(Command.withDescription('List the Actions Agents can call now')),
  ]),
)

const send = Command.make(
  'send',
  {
    text: Argument.String('text').pipe(Argument.withDescription('Message for the agent')),
    session: Flag.String('session').pipe(
      Flag.withAlias('s'),
      Flag.withDescription('Session to send the Message to (default: a new Session)'),
      Flag.optional,
    ),
    agent: agentFlag(
      'Agent of the new Session (default: the Default Agent); not for a Session that exists',
    ),
    detach: Flag.Boolean('detach').pipe(
      Flag.withDescription('Return once the Host has accepted the Message'),
      Flag.withDefault(false),
    ),
  },
  Effect.fn(function* ({ text, session, agent, detach }) {
    const host = yield* Host
    const sent = yield* host.messages.send({
      payload: {
        text,
        sessionId: Option.getOrUndefined(session),
        agent: Option.getOrUndefined(agent),
      },
    })
    yield* Console.error(`kurumi: message ${sent.id}, session ${sent.sessionId}`)
    if (detach) return
    let handedTo = sent.status._tag === 'delivered' ? sent.status.runId : undefined
    const handling = new Set(handedTo === undefined ? [] : [handedTo])
    const shown = new Set<string>()
    const showRemarks = Effect.fn(function* () {
      if (handling.size === 0) return
      const { messages } = yield* host.sessions.get({ params: { id: sent.sessionId } })
      const from = messages.findIndex((m) => m.id === sent.id) + 1
      const to = messages.findIndex((m) => m._tag === 'reply' && m.requestIds.includes(sent.id))
      for (const m of messages.slice(from, to === -1 ? undefined : to))
        if (m._tag === 'remark' && handling.has(m.runId) && !shown.has(m.id)) {
          shown.add(m.id)
          yield* Console.error(m.text)
        }
    })
    const { status: outcome, reply } = yield* host.messages.get({ params: { id: sent.id } }).pipe(
      Effect.tap((m) =>
        Effect.sync(() => {
          if (m.status._tag === 'delivered') handedTo = m.status.runId
          if ('runId' in m.status) handling.add(m.status.runId)
        }),
      ),
      Effect.tap(showRemarks),
      Effect.repeat({
        schedule: Schedule.spaced('200 millis'),
        until: (m) =>
          m.status._tag === 'answered' ||
          m.status._tag === 'unanswered' ||
          (m.status._tag === 'pending' && !m.status.scheduled),
      }),
    )
    const endOf = Effect.fn(function* (runId: string) {
      const { status: ended } = yield* host.runs.get({ params: { id: runId } })
      return ended._tag === 'failed'
        ? `run ${runId} failed: ${ended.reason.split('\n')[0]}`
        : ended._tag === 'interrupted'
          ? `run ${runId} was interrupted by the ${ended.by}`
          : `run ${runId} ended without a reply`
    })
    if (outcome._tag === 'answered' && reply) {
      yield* Console.log(reply.text)
      if (!reply.ok) yield* fail(`the reply failed: ${reply.error ?? 'unknown'}`)
    }
    if (outcome._tag === 'unanswered')
      yield* fail(
        `no reply, and the message is not sent again because the agent may have read it (${yield* endOf(outcome.runId)})`,
      )
    if (outcome._tag === 'pending')
      yield* fail(
        `no run is scheduled; the message waits, and the next message sent to session ${sent.sessionId} starts a run that handles it${handedTo === undefined ? '' : ` (${yield* endOf(handedTo)})`}`,
      )
  }),
).pipe(Command.withDescription('Send a Message to a Session and wait for its Reply'))

const shell = Command.make(
  'shell',
  {
    session: Flag.String('session').pipe(
      Flag.withAlias('s'),
      Flag.withDescription(
        'Session whose Session Workspace the Shell also sees (default: no Session)',
      ),
      Flag.optional,
    ),
    agent: agentFlag(
      "Agent whose Agent Home the Shell sees (default: the Session's Agent, else the Default Agent); not different from the Session's",
    ),
  },
  Effect.fn(function* ({ session, agent }) {
    if (!process.stdin.isTTY)
      yield* new Usage({ message: 'kurumi shell needs a terminal on standard input' })
    const endpoint = yield* HostEndpoint
    const end = yield* Effect.tryPromise({
      try: () =>
        attachShell(endpoint, {
          sessionId: Option.getOrUndefined(session),
          agent: Option.getOrUndefined(agent),
        }),
      catch: (e) =>
        new Usage({
          message: `cannot reach the Host: ${e instanceof Error ? e.message : String(e)}`,
        }),
    })
    if (end._tag === 'refused') yield* end.error
    else if (end._tag === 'closed') yield* fail('the Host closed the shell')
    else process.exitCode = end.code
  }),
).pipe(
  Command.withDescription(
    'Open an interactive shell in an Agent Sandbox with the same isolation as a Run',
  ),
)

const message = Command.make('message').pipe(
  Command.withDescription('Observe Messages'),
  Command.withSubcommands([
    Command.make(
      'show',
      { id: Argument.String('id').pipe(Argument.withDescription('Message id')) },
      Effect.fn(function* ({ id }) {
        const m = yield* (yield* Host).messages.get({ params: { id } })
        yield* Console.log(`id\t${m.id}`)
        yield* Console.log(`session\t${m.sessionId}`)
        yield* Console.log(`status\t${statusText(m.status)}`)
        if ('runId' in m.status) yield* Console.log(`run\t${m.status.runId}`)
        if (m.reply) {
          yield* Console.log(
            `reply\t${m.reply.ok ? 'ok' : `failed: ${m.reply.error ?? 'unknown'}`}`,
          )
          yield* Console.log('')
          yield* Console.log(m.reply.text)
        }
      }),
    ).pipe(Command.withDescription('Show a Message with its status and, once answered, its Reply')),
  ]),
)

const run = Command.make('run').pipe(
  Command.withDescription('Observe and stop Runs'),
  Command.withSubcommands([
    Command.make(
      'list',
      {},
      Effect.fn(function* () {
        for (const r of yield* (yield* Host).runs.list()) yield* printRun(r)
      }),
    ).pipe(Command.withDescription('List Runs, newest first')),
    Command.make(
      'show',
      { id: Argument.String('id').pipe(Argument.withDescription('Run id')) },
      Effect.fn(function* ({ id }) {
        const r = yield* (yield* Host).runs.get({ params: { id } })
        yield* Console.log(JSON.stringify(r, null, 2))
      }),
    ).pipe(
      Command.withDescription(
        'Show a Run with its tool calls and the HTTP requests the gateway observed',
      ),
    ),
    Command.make(
      'cancel',
      { id: Argument.String('id').pipe(Argument.withDescription('Run id')) },
      Effect.fn(function* ({ id }) {
        yield* printRun(yield* (yield* Host).runs.cancel({ params: { id } }))
      }),
    ).pipe(
      Command.withDescription(
        'Stop a running Run once its sandbox is removed; a finished Run is left as it is',
      ),
    ),
  ]),
)

const session = Command.make('session').pipe(
  Command.withDescription('Observe and remove Sessions'),
  Command.withSubcommands([
    Command.make(
      'list',
      { agent: agentFlag('Only the Sessions of this Agent') },
      Effect.fn(function* ({ agent }) {
        for (const s of yield* (yield* Host).sessions.list({
          query: { agent: Option.getOrUndefined(agent) },
        }))
          yield* Console.log(
            `${s.id}\t${s.agent}\t${new Date(s.createdAt).toISOString()}\t${s.runningRunId ?? '-'}`,
          )
      }),
    ).pipe(
      Command.withDescription(
        'List Sessions, newest first, with the Agent and the running Run if any',
      ),
    ),
    Command.make(
      'show',
      { id: Argument.String('id').pipe(Argument.withDescription('Session id')) },
      Effect.fn(function* ({ id }) {
        const {
          session: s,
          messages,
          runs,
          staleSandbox,
        } = yield* (yield* Host).sessions.get({ params: { id } })
        yield* Console.log(`id\t${s.id}`)
        yield* Console.log(`agent\t${s.agent}`)
        yield* Console.log(`running\t${s.runningRunId ?? '-'}`)
        yield* Console.log(`stale sandbox\t${staleSandbox ? 'yes' : 'no'}`)
        yield* Console.log(`created\t${new Date(s.createdAt).toISOString()}`)
        yield* Console.log('')
        for (const m of messages) yield* Console.log(messageLine(m))
        if (messages.length > 0) yield* Console.log('')
        for (const r of runs) yield* printRun(r)
      }),
    ).pipe(
      Command.withDescription(
        'Show a Session with its Requests, Replies and Remarks in the order they were recorded, then its Runs',
      ),
    ),
    Command.make(
      'remove',
      { id: Argument.String('id').pipe(Argument.withDescription('Session id')) },
      Effect.fn(function* ({ id }) {
        yield* (yield* Host).sessions.remove({ params: { id } })
        yield* Console.log(`removed ${id}`)
      }),
    ).pipe(
      Command.withDescription(
        'Remove a Session with its transcript, Session Workspace and Run records; the Agent Home and Workspace stay',
      ),
    ),
  ]),
)

const schedule = Command.make('schedule').pipe(
  Command.withDescription('Manage Schedules'),
  Command.withSubcommands([
    Command.make(
      'add',
      {
        name: Argument.String('name').pipe(Argument.withDescription('Short name of the Schedule')),
        prompt: Flag.String('prompt').pipe(
          Flag.withDescription('What the Agent is asked to do at each scheduled time'),
        ),
        agent: agentFlag('Agent the Schedule belongs to, for good (default: the Default Agent)'),
        ...ruleFlags,
        maxLateness: maxLatenessFlag,
      },
      Effect.fn(function* ({ name, prompt, agent, maxLateness, ...flags }) {
        const rule = (yield* ruleOf(flags)) ?? (yield* new Usage({ message: chooseRule }))
        yield* printSchedule(
          yield* (yield* Host).schedules.add({
            payload: {
              name,
              prompt,
              rule,
              agent: Option.getOrUndefined(agent),
              maxLatenessMs: Option.getOrUndefined(Option.map(maxLateness, (m) => m * 60_000)),
            },
          }),
        )
      }),
    ).pipe(
      Command.withDescription(
        'Add a Schedule and show its next scheduled times; nothing is saved if the rule is refused',
      ),
    ),
    Command.make(
      'list',
      { agent: agentFlag('Only the Schedules of this Agent') },
      Effect.fn(function* ({ agent }) {
        for (const s of yield* (yield* Host).schedules.list({
          query: { agent: Option.getOrUndefined(agent) },
        }))
          yield* Console.log(
            `${s.id}\t${s.agent}\t${s.status}\t${oneLine(s.name)}\t${describeRule(s.rule)}\t${s.next[0] === undefined ? '-' : formatScheduleTime(s.rule, s.next[0])}`,
          )
      }),
    ).pipe(
      Command.withDescription(
        'List Schedules, newest first, with the status and the next scheduled time',
      ),
    ),
    Command.make(
      'show',
      { id: Argument.String('id').pipe(Argument.withDescription('Schedule id')) },
      Effect.fn(function* ({ id }) {
        const detail = yield* (yield* Host).schedules.get({ params: { id } })
        yield* printSchedule(detail.schedule)
        for (const o of detail.occurrences) yield* printOccurrence(detail.schedule.rule, o)
      }),
    ).pipe(
      Command.withDescription(
        'Show a Schedule with its next scheduled times and its Occurrences, newest first',
      ),
    ),
    Command.make(
      'set',
      {
        id: Argument.String('id').pipe(Argument.withDescription('Schedule id')),
        name: Flag.String('name').pipe(Flag.withDescription('New name'), Flag.optional),
        prompt: Flag.String('prompt').pipe(Flag.withDescription('New prompt'), Flag.optional),
        ...ruleFlags,
        maxLateness: maxLatenessFlag,
      },
      Effect.fn(function* ({ id, name, prompt, maxLateness, ...flags }) {
        const rule = yield* ruleOf(flags)
        const payload = {
          name: Option.getOrUndefined(name),
          prompt: Option.getOrUndefined(prompt),
          rule,
          maxLatenessMs: Option.getOrUndefined(Option.map(maxLateness, (m) => m * 60_000)),
        }
        if (Object.values(payload).every((v) => v === undefined))
          yield* new Usage({ message: 'nothing to change' })
        yield* printSchedule(yield* (yield* Host).schedules.set({ params: { id }, payload }))
      }),
    ).pipe(
      Command.withDescription(
        'Change a Schedule. A new rule replaces the whole rule, and no time before the change is run',
      ),
    ),
    ...(['pause', 'resume'] as const).map((verb) =>
      Command.make(
        verb,
        { id: Argument.String('id').pipe(Argument.withDescription('Schedule id')) },
        Effect.fn(function* ({ id }) {
          const host = yield* Host
          yield* printSchedule(
            yield* (verb === 'pause' ? host.schedules.pause : host.schedules.resume)({
              params: { id },
            }),
          )
        }),
      ).pipe(
        Command.withDescription(
          verb === 'pause'
            ? 'Pause a Schedule so that it starts no Run'
            : 'Resume a paused Schedule; the times it missed while paused are not run',
        ),
      ),
    ),
    Command.make(
      'rm',
      { id: Argument.String('id').pipe(Argument.withDescription('Schedule id')) },
      Effect.fn(function* ({ id }) {
        yield* (yield* Host).schedules.remove({ params: { id } })
        yield* Console.log(`removed ${id}`)
      }),
    ).pipe(Command.withDescription('Remove a Schedule with its Occurrences; its Runs stay')),
  ]),
)

Command.make('kurumi').pipe(
  Command.withDescription('Operate and observe the Kurumi Host'),
  Command.withSubcommands([
    status,
    agents,
    connection,
    grant,
    action,
    send,
    shell,
    message,
    run,
    session,
    schedule,
  ]),
  Command.provide(Host.layer),
  Command.run({ version: '2.0.0' }),
  Effect.catchTags({
    ConnectionRejected: (e) => fail(e.message),
    AgentRejected: (e) => fail(e.message),
    AgentNotFound: (e) => fail(`no agent named ${e.name}`),
    ActionsUnavailable: (e) => fail(`the Action list is unavailable: ${e.message}`),
    GrantRejected: (e) => fail(e.message),
    ConnectionNotFound: (e) => fail(`no connection named ${e.name}`),
    MessageRejected: (e) => fail(e.message),
    RequestNotFound: (e) => fail(`no message ${e.id}`),
    RunNotFound: (e) => fail(`no run ${e.id}`),
    SessionNotFound: (e) => fail(`no session ${e.id}`),
    SessionBusy: (e) => fail(sessionBusyMessage(e)),
    ShellRejected: (e) => fail(e.message),
    ScheduleRejected: (e) => fail(e.message),
    ScheduleNotFound: (e) => fail(`no schedule ${e.id}`),
    Usage: (e) => fail(e.message),
    SchemaError: (e) => fail(e.message),
    HttpClientError: (e) => fail(`cannot reach the Host: ${e.message}`),
    HostTokenMissing: (e) =>
      fail(
        `no Host token at ${e.path}; start the Host with bun run host or kurumi-launchd start host`,
      ),
  }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
)
