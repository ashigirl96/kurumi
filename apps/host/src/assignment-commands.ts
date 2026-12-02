import { ConnectionStore, exclusive, findConnection } from '@kurumi/connections/store'
import {
  CliRouteTaken,
  addAssignment,
  listAssignments,
  removeAssignment,
} from '@kurumi/instance/assignment'
import { Effect } from 'effect'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { connectionNames, withStore } from './connection-store.ts'
import { defaultAgent, readInstance, withInstanceDb } from './instances.ts'
import { UserError } from './user-error.ts'

export const assignmentCommands = {
  'assignment add': {
    words: ['assignment', 'add'],
    args: [
      { name: 'instance', value: { kind: 'instance' } },
      { name: 'connection', value: { kind: 'connection' } },
    ],
    options: [
      { name: 'agent', value: { kind: 'text' } },
      { name: 'cli', value: 'flag' },
      { name: 'allow', value: 'flag' },
    ],
    access: 'write',
  },
  'assignment list': {
    words: ['assignment', 'list'],
    args: [{ name: 'instance', value: { kind: 'instance' } }],
    options: [],
    access: 'read',
  },
  'assignment remove': {
    words: ['assignment', 'remove'],
    args: [
      { name: 'instance', value: { kind: 'instance' } },
      { name: 'connection', value: { kind: 'connection' } },
    ],
    options: [
      { name: 'agent', value: { kind: 'text' } },
      { name: 'cli', value: 'flag' },
    ],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

const existingAgent = async (home: string, instance: string, name: string | undefined) => {
  const agent = name ?? defaultAgent
  if (!(await readInstance(home, instance)).agents.some((a) => a.name === agent))
    throw new UserError(`no agent named ${agent} in ${instance}`)
  return agent
}

export const assignmentHandlers = {
  'assignment add': async ({ args: [instance = '', name = ''], options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, instance, options.agent)
    await withStore(
      home,
      deps.places,
      'create',
      Effect.gen(function* () {
        const store = yield* ConnectionStore
        const find = (by: { id: string } | { name: string }) =>
          Effect.runPromise(findConnection(by).pipe(Effect.provideService(ConnectionStore, store)))
        // 確かめてから書くまで保管の書き込みロックを持つので、確かめた Connection は書く間に消えない。
        yield* exclusive(async () => {
          const connection = await find({ name })
          if (!connection) throw new UserError(`no connection named ${name}`)
          const cli = options.cli === 'true' ? (connection.routes.cli?.destinations ?? []) : []
          if (options.cli === 'true' && cli.length === 0)
            throw new UserError(`connection ${name} has no CLI destination`)
          await withInstanceDb(
            home.path,
            instance,
            addAssignment({
              agent,
              connectionId: connection.id,
              defaultDecision: options.allow === 'true' ? 'allow' : 'ask',
              cli,
            }),
          ).catch(async (e: unknown) => {
            if (!(e instanceof CliRouteTaken)) throw e
            const other = await find({ id: e.connectionId })
            throw new UserError(
              `${e.host}:${e.port} is already routed to ${other?.name ?? e.connectionId} for agent ${agent}`,
            )
          })
        })
      }),
    )
    deps.out(`assigned ${name} to agent ${agent} of ${instance}`)
  },
  'assignment list': async ({ args: [instance = ''], ctx: { deps, home } }) => {
    await readInstance(home.path, instance)
    const names = connectionNames(home.path)
    for (const a of await withInstanceDb(home.path, instance, listAssignments))
      deps.out(
        [
          a.agent,
          names.get(a.connectionId) ?? `${a.connectionId} (not in the store)`,
          a.defaultDecision,
          a.cli.length === 0 ? '-' : a.cli.map((d) => `${d.host}:${d.port}`).join(','),
          `${a.rules} rules`,
        ].join('\t'),
      )
  },
  'assignment remove': async ({
    args: [instance = '', name = ''],
    options,
    ctx: { deps, home },
  }) => {
    const agent = await existingAgent(home.path, instance, options.agent)
    const mine = (await withInstanceDb(home.path, instance, listAssignments)).filter(
      (a) => a.agent === agent,
    )
    // 保管から消えた Connection への Assignment も、id を渡せば外せる。
    const target = [...connectionNames(home.path)].find(([, n]) => n === name)?.[0] ?? name
    if (!mine.some((a) => a.connectionId === target))
      throw new UserError(`${name} is not assigned to agent ${agent} of ${instance}`)
    await withInstanceDb(
      home.path,
      instance,
      removeAssignment(agent, target, options.cli === 'true' ? 'cli' : undefined),
    )
    deps.out(
      options.cli === 'true'
        ? `removed the CLI route of ${name} from agent ${agent}`
        : `removed ${name} from agent ${agent}`,
    )
  },
} satisfies Record<string, Handler>
