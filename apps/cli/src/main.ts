#!/usr/bin/env bun
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'

import { BunRuntime, BunServices } from '@effect/platform-bun'
import { templates } from '@kurumi/connections/model'
import {
  HostApi,
  hostTokenPath,
  kurumiHome,
  type Run,
  workspaceBusyMessage,
} from '@kurumi/host-api'
import { Config, Console, Context, Data, Effect, flow, Layer, Option, Schedule } from 'effect'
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
    `${run.id}\t${run.status._tag}\t${new Date(run.startedAt).toISOString()}\t${run.prompt}`,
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
            `${c.name}\t${c.destinations.map((d) => `${d.host}:${d.port}`).join(' ')}\t${c.plugin ?? '-'}`,
          )
      }),
    ).pipe(Command.withDescription('List Connections with their destinations and Plugin')),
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

const deniedHost = Command.make('denied-host').pipe(
  Command.withDescription('Manage Denied Hosts, the destinations an Agent can never reach'),
  Command.withSubcommands([
    Command.make(
      'list',
      {},
      Effect.fn(function* () {
        for (const h of yield* (yield* Host).deniedHosts.list()) yield* Console.log(h)
      }),
    ).pipe(Command.withDescription('List Denied Hosts')),
    Command.make(
      'add',
      { host: Argument.String('host').pipe(Argument.withDescription('Host name or IP to deny')) },
      Effect.fn(function* ({ host }) {
        yield* (yield* Host).deniedHosts.add({ payload: { host } })
        yield* Console.log(`added ${host}`)
      }),
    ).pipe(Command.withDescription('Add a Denied Host')),
    Command.make(
      'replace',
      {
        old: Argument.String('old').pipe(Argument.withDescription('Denied Host to rewrite')),
        host: Argument.String('new').pipe(Argument.withDescription('Name to put in its place')),
      },
      Effect.fn(function* ({ old, host }) {
        yield* (yield* Host).deniedHosts.replace({ params: { host: old }, payload: { host } })
        yield* Console.log(`replaced ${old} with ${host}`)
      }),
    ).pipe(Command.withDescription('Rewrite a Denied Host in place')),
    Command.make(
      'remove',
      { host: Argument.String('host').pipe(Argument.withDescription('Denied Host to remove')) },
      Effect.fn(function* ({ host }) {
        yield* (yield* Host).deniedHosts.remove({ params: { host } })
        yield* Console.log(`removed ${host}`)
      }),
    ).pipe(Command.withDescription('Remove a Denied Host')),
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

const run = Command.make('run').pipe(
  Command.withDescription('Start and observe Runs'),
  Command.withSubcommands([
    Command.make(
      'start',
      {
        prompt: Argument.String('prompt').pipe(Argument.withDescription('Prompt for the agent')),
        connections: Flag.String('connection').pipe(
          Flag.withAlias('c'),
          Flag.withDescription('Connection the Run may use (repeatable)'),
          Flag.atLeast(0),
        ),
        workspace: Flag.String('workspace').pipe(
          Flag.withAlias('w'),
          Flag.withDescription(
            'Workspace whose Session the Run continues (default: a new Workspace)',
          ),
          Flag.optional,
        ),
        detach: Flag.Boolean('detach').pipe(
          Flag.withDescription('Return once the Run has started'),
          Flag.withDefault(false),
        ),
      },
      Effect.fn(function* ({ prompt, connections, workspace, detach }) {
        const host = yield* Host
        const started = yield* host.runs.start({
          payload: {
            prompt,
            connectionNames: connections,
            workspaceId: Option.getOrUndefined(workspace),
          },
        })
        yield* Console.error(
          `kurumi: run ${started.id}, workspace ${started.workspaceId}, session ${started.sessionId}`,
        )
        if (detach) return
        const done = yield* host.runs.get({ params: { id: started.id } }).pipe(
          Effect.repeat({
            schedule: Schedule.spaced('1 second'),
            until: (r) => r.status._tag !== 'running',
          }),
        )
        for (const e of done.events)
          if (e.kind !== 'sent' && e.kind !== 'tunneled')
            yield* Console.error(`kurumi: gateway observed ${JSON.stringify(e)}`)
        if (done.status._tag === 'succeeded') yield* Console.log(done.status.result)
        if (done.status._tag === 'failed') yield* fail(`the run failed: ${done.status.reason}`)
        if (done.status._tag === 'interrupted')
          yield* fail(`the run was interrupted by the ${done.status.by}`)
      }),
    ).pipe(Command.withDescription('Start a Run and wait for its reply')),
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

const workspace = Command.make('workspace').pipe(
  Command.withDescription('Observe, reset and remove Workspaces'),
  Command.withSubcommands([
    Command.make(
      'list',
      {},
      Effect.fn(function* () {
        for (const w of yield* (yield* Host).workspaces.list())
          yield* Console.log(
            `${w.id}\t${w.sessionId}\t${new Date(w.createdAt).toISOString()}\t${w.runningRunId ?? '-'}`,
          )
      }),
    ).pipe(Command.withDescription('List Workspaces, newest first, with the running Run if any')),
    Command.make(
      'show',
      { id: Argument.String('id').pipe(Argument.withDescription('Workspace id')) },
      Effect.fn(function* ({ id }) {
        const {
          workspace: w,
          runs,
          staleSandbox,
        } = yield* (yield* Host).workspaces.get({ params: { id } })
        yield* Console.log(`id\t${w.id}`)
        yield* Console.log(`session\t${w.sessionId}`)
        yield* Console.log(`files\t${w.files}`)
        yield* Console.log(`running\t${w.runningRunId ?? '-'}`)
        yield* Console.log(`stale sandbox\t${staleSandbox ? 'yes' : 'no'}`)
        yield* Console.log(`created\t${new Date(w.createdAt).toISOString()}`)
        const bySession = Map.groupBy(runs, (r) => r.sessionId)
        for (const sid of new Set([w.sessionId, ...bySession.keys()])) {
          yield* Console.log(`\nsession ${sid}${sid === w.sessionId ? ' (active)' : ''}`)
          for (const r of bySession.get(sid) ?? []) yield* printRun(r)
        }
      }),
    ).pipe(Command.withDescription('Show a Workspace with its Runs grouped by Session')),
    Command.make(
      'reset',
      { id: Argument.String('id').pipe(Argument.withDescription('Workspace id')) },
      Effect.fn(function* ({ id }) {
        const w = yield* (yield* Host).workspaces.reset({ params: { id } })
        yield* Console.log(`reset ${w.id}, session ${w.sessionId}`)
      }),
    ).pipe(
      Command.withDescription(
        'Start a new Session in the Workspace; its files and Runs stay, the old conversation is deleted',
      ),
    ),
    Command.make(
      'remove',
      { id: Argument.String('id').pipe(Argument.withDescription('Workspace id')) },
      Effect.fn(function* ({ id }) {
        yield* (yield* Host).workspaces.remove({ params: { id } })
        yield* Console.log(`removed ${id}`)
      }),
    ).pipe(
      Command.withDescription('Remove a Workspace with its files, transcripts and Run records'),
    ),
  ]),
)

const instructions = Command.make('instructions').pipe(
  Command.withDescription(
    'Read the Kurumi Instructions, and read and edit the User Instructions Agents get in every Run',
  ),
  Command.withSubcommands([
    Command.make(
      'kurumi',
      {},
      Effect.fn(function* () {
        for (const f of yield* (yield* Host).instructions.kurumi())
          yield* Console.log(`==> ${f.path} <==\n${f.content}`)
      }),
    ).pipe(Command.withDescription('Show the Kurumi Instructions, which are read-only')),
    Command.make(
      'list',
      {},
      Effect.fn(function* () {
        for (const e of yield* (yield* Host).instructions.list())
          yield* Console.log(`${e.hash}\t${e.size}\t${e.path}`)
      }),
    ).pipe(Command.withDescription('List the User Instructions files with their hash and size')),
    Command.make(
      'show',
      {
        path: Argument.String('path').pipe(
          Argument.withDescription('CLAUDE.md or skills/<name>/...'),
        ),
      },
      Effect.fn(function* ({ path }) {
        const f = yield* (yield* Host).instructions.read({ query: { path } })
        yield* Console.error(`kurumi: hash ${f.hash}`)
        process.stdout.write(f.content)
      }),
    ).pipe(Command.withDescription('Print a User Instructions file; its hash goes to stderr')),
    Command.make(
      'write',
      {
        path: Argument.String('path').pipe(
          Argument.withDescription('CLAUDE.md or skills/<name>/...'),
        ),
        expect: Flag.String('expect').pipe(
          Flag.withDescription('Hash the file had when you read it (omit to create a new file)'),
          Flag.optional,
        ),
      },
      Effect.fn(function* ({ path, expect }) {
        const content = yield* Effect.promise(() => Bun.stdin.text())
        const e = yield* (yield* Host).instructions.write({
          payload: { path, content, hash: Option.getOrUndefined(expect) },
        })
        yield* Console.log(`wrote ${e.path}\t${e.hash}`)
      }),
    ).pipe(Command.withDescription('Write a User Instructions file from stdin')),
    Command.make(
      'remove',
      {
        path: Argument.String('path').pipe(
          Argument.withDescription('CLAUDE.md or skills/<name>/...'),
        ),
        expect: Flag.String('expect').pipe(
          Flag.withDescription('Hash the file had when you read it'),
        ),
      },
      Effect.fn(function* ({ path, expect }) {
        yield* (yield* Host).instructions.remove({ query: { path, hash: expect } })
        yield* Console.log(`removed ${path}`)
      }),
    ).pipe(Command.withDescription('Remove a User Instructions file')),
  ]),
)

Command.make('kurumi').pipe(
  Command.withDescription('Operate and observe the Kurumi Host'),
  Command.withSubcommands([status, connection, deniedHost, action, run, workspace, instructions]),
  Command.provide(Host.layer),
  Command.run({ version: '2.0.0' }),
  Effect.catchTags({
    ConnectionRejected: (e) => fail(e.message),
    DeniedHostRejected: (e) => fail(e.message),
    ActionsUnavailable: (e) => fail(`the Action list is unavailable: ${e.message}`),
    ConnectionNotFound: (e) => fail(`no connection named ${e.name}`),
    RunRejected: (e) => fail(e.message),
    RunNotFound: (e) => fail(`no run ${e.id}`),
    WorkspaceNotFound: (e) => fail(`no workspace ${e.id}`),
    WorkspaceBusy: (e) => fail(workspaceBusyMessage(e)),
    UserInstructionsConflict: (e) =>
      fail(
        `${e.path} is not as expected (it changed since you read it, it already exists, or it is gone); read it again`,
      ),
    UserInstructionsRejected: (e) => fail(e.message),
    UserInstructionNotFound: (e) => fail(`no User Instructions file ${e.path}`),
    HttpClientError: (e) => fail(`cannot reach the Host: ${e.message}`),
    HostTokenMissing: (e) =>
      fail(
        `no Host token at ${e.path}; start the Host with bun run host or kurumi-launchd start host`,
      ),
  }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
)
