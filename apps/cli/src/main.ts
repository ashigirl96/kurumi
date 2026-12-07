#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { templates } from '@kurumi/connections/model'
import {
  HostApi,
  hostTokenPath,
  kurumiHome,
  type MessageStatus,
  type Run,
  sessionBusyMessage,
} from '@kurumi/host-api'
import {
  Config,
  Console,
  Context,
  Data,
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

class Host extends Context.Service<Host, HttpApiClient.ForApi<typeof HostApi>>()(
  'kurumi/cli/Host',
) {
  static readonly layer = Layer.effect(
    Host,
    Effect.gen(function* () {
      const baseUrl = yield* Config.String('KURUMI_HOST_URL').pipe(
        Config.withDefault('http://127.0.0.1:7420'),
      )
      const path = hostTokenPath(kurumiHome(process.env, homedir()))
      const token = yield* Effect.try({
        try: () => readFileSync(path, 'utf8').trim(),
        catch: () => new HostTokenMissing({ path }),
      })
      return yield* HttpApiClient.make(HostApi, {
        baseUrl,
        transformClient: HttpClient.mapRequest(flow(HttpClientRequest.bearerToken(token))),
      })
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer))
}

const fail = (message: string) =>
  Console.error(`kurumi: ${message}`).pipe(
    Effect.andThen(Effect.sync(() => (process.exitCode = 1))),
  )

const printRun = (run: Run) =>
  Console.log(
    `${run.id}\t${run.status._tag}\t${new Date(run.startedAt).toISOString()}\t${run.replies.length} replies`,
  )

const oneLine = (text: string) => text.replaceAll(/\s+/g, ' ')

const statusText = (status: MessageStatus) =>
  Match.valueTags(status, {
    pending: (s) => (s.scheduled ? 'pending' : 'pending (no run is scheduled)'),
    delivered: (s) => `handed to run ${s.runId} (the agent may not have read it yet)`,
    answered: (s) => `answered by reply ${s.replyId}`,
    unanswered: () => 'unanswered',
  })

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
            `${c.name}\t${c.enabled ? 'enabled' : 'disabled'}\t${c.destinations.map((d) => `${d.host}:${d.port}`).join(' ')}\t${c.plugin ?? '-'}`,
          )
      }),
    ).pipe(
      Command.withDescription(
        'List Connections with whether they are enabled, destinations and Plugin',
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
    ).pipe(Command.withDescription('Add a Connection, reading the secret from stdin')),
    ...[true, false].map((enabled) =>
      Command.make(
        enabled ? 'enable' : 'disable',
        {
          name: Argument.String('name').pipe(
            Argument.withDescription(
              enabled ? 'Connection every Run will use' : 'Connection no Run will use',
            ),
          ),
        },
        Effect.fn(function* ({ name }) {
          yield* (yield* Host).connections.setEnabled({ params: { name }, payload: { enabled } })
          yield* Console.log(`${enabled ? 'enabled' : 'disabled'} ${name}`)
        }),
      ).pipe(
        Command.withDescription(
          enabled ? 'Enable a Connection for all Runs' : 'Disable a Connection for all Runs',
        ),
      ),
    ),
    Command.make(
      'remove',
      { name: Argument.String('name').pipe(Argument.withDescription('Connection to remove')) },
      Effect.fn(function* ({ name }) {
        yield* (yield* Host).connections.remove({ params: { name } })
        yield* Console.log(`removed ${name}`)
      }),
    ).pipe(Command.withDescription('Remove a Connection')),
  ]),
)

const action = Command.make('action').pipe(
  Command.withDescription('Observe the Actions Agents can call'),
  Command.withSubcommands([
    Command.make(
      'list',
      {},
      Effect.fn(function* () {
        for (const a of yield* (yield* Host).actions.list())
          yield* Console.log(`${a.plugin}\t${a.action}\t${a.access}\t${a.description}`)
      }),
    ).pipe(Command.withDescription('List the Actions of the Plugins Kurumi supports')),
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
    detach: Flag.Boolean('detach').pipe(
      Flag.withDescription('Return once the Host has accepted the Message'),
      Flag.withDefault(false),
    ),
  },
  Effect.fn(function* ({ text, session, detach }) {
    const host = yield* Host
    const sent = yield* host.messages.send({
      payload: { text, sessionId: Option.getOrUndefined(session) },
    })
    yield* Console.error(`kurumi: message ${sent.id}, session ${sent.sessionId}`)
    if (detach) return
    let handedTo = sent.status._tag === 'delivered' ? sent.status.runId : undefined
    const { status: outcome, reply } = yield* host.messages.get({ params: { id: sent.id } }).pipe(
      Effect.tap((m) =>
        Effect.sync(() => {
          if (m.status._tag === 'delivered') handedTo = m.status.runId
        }),
      ),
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
      {},
      Effect.fn(function* () {
        for (const s of yield* (yield* Host).sessions.list())
          yield* Console.log(
            `${s.id}\t${new Date(s.createdAt).toISOString()}\t${s.runningRunId ?? '-'}`,
          )
      }),
    ).pipe(Command.withDescription('List Sessions, newest first, with the running Run if any')),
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
        yield* Console.log(`running\t${s.runningRunId ?? '-'}`)
        yield* Console.log(`stale sandbox\t${staleSandbox ? 'yes' : 'no'}`)
        yield* Console.log(`created\t${new Date(s.createdAt).toISOString()}`)
        yield* Console.log('')
        for (const m of messages)
          yield* Console.log(
            `${m.id}\t${statusText(m.status)}\t${oneLine(m.text)}${m.reply ? `\t${oneLine(m.reply.text)}` : ''}`,
          )
        if (messages.length > 0) yield* Console.log('')
        for (const r of runs) yield* printRun(r)
      }),
    ).pipe(Command.withDescription('Show a Session with its Messages and Runs')),
    Command.make(
      'remove',
      { id: Argument.String('id').pipe(Argument.withDescription('Session id')) },
      Effect.fn(function* ({ id }) {
        yield* (yield* Host).sessions.remove({ params: { id } })
        yield* Console.log(`removed ${id}`)
      }),
    ).pipe(
      Command.withDescription(
        'Remove a Session with its transcript and Run records; the files in /work stay',
      ),
    ),
  ]),
)

Command.make('kurumi').pipe(
  Command.withDescription('Operate and observe the Kurumi Host'),
  Command.withSubcommands([status, connection, action, send, message, run, session]),
  Command.provide(Host.layer),
  Command.run({ version: '2.0.0' }),
  Effect.catchTags({
    ConnectionRejected: (e) => fail(e.message),
    ActionsUnavailable: (e) => fail(`the Action list is unavailable: ${e.message}`),
    ConnectionNotFound: (e) => fail(`no connection named ${e.name}`),
    MessageRejected: (e) => fail(e.message),
    MessageNotFound: (e) => fail(`no message ${e.id}`),
    RunNotFound: (e) => fail(`no run ${e.id}`),
    SessionNotFound: (e) => fail(`no session ${e.id}`),
    SessionBusy: (e) => fail(sessionBusyMessage(e)),
    HttpClientError: (e) => fail(`cannot reach the Host: ${e.message}`),
    HostTokenMissing: (e) =>
      fail(
        `no Host token at ${e.path}; start the Host with bun run host or kurumi-launchd start host`,
      ),
  }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
)
