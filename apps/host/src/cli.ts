import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'

import {
  connectorContainerDir,
  connectorImageTag,
  dockerConnectorSandbox,
} from '@kurumi/agent-runtime/connector-sandbox'
import { addControlRequest } from '@kurumi/agent-runtime/control-store'
import { listBackups, restoreMemory } from '@kurumi/agent-runtime/memory'
import { defaultTurnSlots } from '@kurumi/agent-runtime/runtime'
import { agentContainerDir, agentImageTag } from '@kurumi/agent-runtime/sandbox'
import { findSession, listAccess, setAccess, setStyle } from '@kurumi/agent-runtime/store'
import { nameRule } from '@kurumi/connections/names'
import { ConnectionStore, exclusive, findConnection } from '@kurumi/connections/store'
import {
  ensureAgent,
  removeChannel,
  setChannel,
  setOccurrenceSlots,
  setSlackUser,
  updateAgent,
} from '@kurumi/settings/store'
import { defaultApiBase, slackChannelName } from '@kurumi/slack-channel/deliver'
import { Effect } from 'effect'

import { assignmentHandlers } from './assignment-commands.ts'
import { routeSlack } from './candidate-input.ts'
import type { CliDeps, Handler } from './cli-types.ts'
import { type CommandId, type CommandSpec, commands } from './commands.ts'
import { completeIn } from './complete.ts'
import { zshScript } from './completion.ts'
import { connectionHandlers } from './connection-commands.ts'
import { connectionNames, migrateStore, withStore } from './connection-store.ts'
import { connectorHandlers } from './connector-commands.ts'
import { describeConversation, existingAgent, findConversation } from './conversation-lookup.ts'
import { egressHandlers, egressLimits } from './egress-commands.ts'
import {
  defaultAgent,
  ensureAgentDir,
  migrateHome,
  readSettings,
  requireDb,
  withDb,
} from './home-db.ts'
import { type KurumiHome, detectEntry, homePathOf, openHome } from './home.ts'
import { assertSameRelease, isRunning } from './host-lock.ts'
import { prepareImage } from './image.ts'
import { installRelease } from './install.ts'
import { installLaunchAgent, hostLabel, removeLaunchAgent } from './launch-agent.ts'
import { lockSupported, release } from './lock.ts'
import { oauthHandlers } from './oauth-commands.ts'
import { agentDir } from './paths.ts'
import { type InstallFlags, update } from './release.ts'
import { ruleHandlers } from './rule-commands.ts'
import { scheduleHandlers } from './schedule-commands.ts'
import { createAppUrl } from './slack-app.ts'
import { realSystem } from './system.ts'
import { holdUpdateLock } from './update-lock.ts'
import { UserError, positiveInt } from './user-error.ts'

// 生の受信のために、全体のターンの枠を 1 つ残す。
const maxOccurrenceSlots = defaultTurnSlots - 1
const occurrenceSlotsRefusal = `--occurrence-slots is a whole number from 1 to ${maxOccurrenceSlots}`

export type { CliDeps } from './cli-types.ts'

class UsageError extends Error {}

const placeholder = (o: CommandSpec['options'][number]) =>
  o.value === 'flag'
    ? ''
    : o.value.kind === 'choice'
      ? ` ${o.value.values.join('|')}`
      : ` <${o.name}>`

const usage = `usage:\n${Object.values<CommandSpec>(commands)
  .filter((c) => !c.hidden)
  .map((c) =>
    [
      '  kurumi',
      ...c.words,
      ...c.args.map((a) => `<${a.name}>`),
      ...c.options.map((o) => {
        const flag = `--${o.name}${placeholder(o)}`
        return o.required ? flag : `[${flag}]`
      }),
    ].join(' '),
  )
  .join('\n')}`

const parseCommand = (spec: CommandSpec, rest: readonly string[]) => {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...rest],
      options: Object.fromEntries(
        spec.options.map((o) => [
          o.name,
          { type: o.value === 'flag' ? 'boolean' : 'string', multiple: o.multiple === true },
        ]),
      ),
      allowPositionals: true,
    })
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e))
  }
  const args = parsed.positionals
  if (args.length !== spec.args.length)
    throw new UsageError(
      spec.args.length === 0 ? 'unexpected argument' : `expected ${spec.args.length} argument`,
    )
  const options: Record<string, string | undefined> = {}
  const lists: Record<string, readonly string[]> = {}
  for (const o of spec.options) {
    const raw = parsed.values[o.name]
    if (Array.isArray(raw)) {
      lists[o.name] = raw.filter((v): v is string => typeof v === 'string')
      continue
    }
    const value = raw === true ? 'true' : typeof raw === 'string' ? raw : undefined
    if (value === undefined && o.required) throw new UsageError(`--${o.name} is required`)
    if (
      value !== undefined &&
      o.value !== 'flag' &&
      o.value.kind === 'choice' &&
      !o.value.values.includes(value)
    )
      throw new UsageError(`--${o.name} must be ${o.value.values.join('|')}`)
    options[o.name] = value
  }
  return { args, options, lists }
}

const releaseOnly = (deps: CliDeps, home: KurumiHome) => {
  if (deps.origin.kind !== 'release')
    throw new UserError('launch agents run releases; run this from an installed release')
  if (home.path !== deps.places.productionHome)
    throw new UserError(
      `launch agents run the production home ${deps.places.productionHome}, not ${home.path}; unset KURUMI_HOME`,
    )
}

const flagsOf = (options: Record<string, string | undefined>): InstallFlags => ({
  now: options.now === 'true',
  rebuildImage: options['rebuild-image'] === 'true',
})

const handlers: { [K in Exclude<CommandId, '__complete'>]: Handler } = {
  ...connectionHandlers,
  ...connectorHandlers,
  ...oauthHandlers,
  ...assignmentHandlers,
  ...ruleHandlers,
  ...egressHandlers,
  ...scheduleHandlers,
  show: async ({ ctx: { deps, home } }) => {
    const { agents, channels, egressHosts, slackUser, assignments, occurrenceSlots } =
      await readSettings(home.path)
    deps.out(`host: ${lockSupported && isRunning(home.path) ? 'running' : 'stopped'}`)
    const connections = connectionNames(home.path)
    for (const a of agents) {
      deps.out(`agent ${a.name}`)
      deps.out(`  model: ${a.model ?? '-'}`)
      deps.out(`  git: ${a.gitName ?? '-'} <${a.gitEmail ?? '-'}>`)
      deps.out(`  schedules by others: ${a.scheduleLimit} each, ${a.scheduleDays} days`)
      for (const c of channels.filter((x) => x.agent === a.name))
        deps.out(
          `  slack app: ${connections.get(c.connectionId) ?? `${c.connectionId} (not in the store)`}`,
        )
      for (const p of assignments.filter((x) => x.agent === a.name))
        deps.out(
          `  assignment: ${connections.get(p.connectionId) ?? `${p.connectionId} (not in the store)`} default: ${p.defaultDecision} cli: ${p.cli.map((d) => `${d.host}:${d.port}`).join(',') || '-'} rules: ${p.rules}`,
        )
      deps.out(
        a.egress === 'open'
          ? '  egress: open (traffic that does not use a Connection is not restricted)'
          : '  egress: restricted',
      )
      for (const h of egressHosts.filter((x) => x.agent === a.name))
        deps.out(`  egress host: ${h.host}`)
    }
    deps.out(`slack user: ${slackUser ?? '-'}`)
    deps.out(`occurrence slots: ${occurrenceSlots}`)
    for (const line of egressLimits) deps.out(`note: ${line}`)
  },
  set: async ({ options, ctx: { deps, home } }) => {
    const user = options['slack-user']
    const slots = options['occurrence-slots']
    if (user === undefined && slots === undefined)
      throw new UserError('give --slack-user or --occurrence-slots')
    const slotCount = slots === undefined ? undefined : positiveInt(slots, occurrenceSlotsRefusal)
    if (slotCount !== undefined && slotCount > maxOccurrenceSlots)
      throw new UserError(occurrenceSlotsRefusal)
    if (user !== undefined) {
      await withDb(home.path, setSlackUser(user))
      deps.out(`slack user: ${user}`)
    }
    if (slotCount !== undefined) {
      await withDb(home.path, setOccurrenceSlots(slotCount))
      deps.out(`occurrence slots: ${slotCount}`)
    }
  },
  'agent set': async ({ options, ctx: { deps, home } }) => {
    requireDb(home.path)
    const agent = options.agent ?? defaultAgent
    if (!nameRule.test(agent)) throw new UserError(`invalid agent name ${agent}`)
    const wholeNumbers = ['schedule-limit', 'schedule-days'] as const
    for (const name of wholeNumbers) {
      const value = options[name]
      if (value !== undefined) positiveInt(value, `--${name} is a whole number of 1 or more`)
    }
    const slackApp = options['slack-app']
    const noSlackApp = options['no-slack-app'] !== undefined
    if (slackApp !== undefined && noSlackApp)
      throw new UserError('pass --slack-app or --no-slack-app, not both')
    // 確かめてから書くまで保管の書き込みロックを持つので、確かめた Connection は書く間に消えない。
    await withStore(
      home,
      deps.places,
      'create',
      Effect.gen(function* () {
        const store = yield* ConnectionStore
        yield* exclusive(async () => {
          const connection =
            slackApp === undefined
              ? undefined
              : await Effect.runPromise(
                  findConnection({ name: slackApp }).pipe(
                    Effect.provideService(ConnectionStore, store),
                  ),
                )
          if (slackApp !== undefined) {
            if (!connection) throw new UserError(`no connection named ${slackApp}`)
            if (connection.service !== 'slack')
              throw new UserError(`connection ${slackApp} is not a Slack app`)
            const owner = (await readSettings(home.path)).channels.find(
              (c) => c.connectionId === connection.id && c.agent !== agent,
            )
            if (owner)
              throw new UserError(`${slackApp} is already the Slack app of agent ${owner.agent}`)
          }
          if (noSlackApp && !(await readSettings(home.path)).agents.some((a) => a.name === agent))
            throw new UserError(`no agent named ${agent}`)
          ensureAgentDir(home.path, agent)
          await withDb(
            home.path,
            Effect.gen(function* () {
              yield* ensureAgent(agent)
              yield* updateAgent(agent, {
                ...(options.model !== undefined && { model: options.model }),
                ...(options['git-name'] !== undefined && { gitName: options['git-name'] }),
                ...(options['git-email'] !== undefined && { gitEmail: options['git-email'] }),
                ...(options['schedule-limit'] !== undefined && {
                  scheduleLimit: Number(options['schedule-limit']),
                }),
                ...(options['schedule-days'] !== undefined && {
                  scheduleDays: Number(options['schedule-days']),
                }),
              })
              if (connection) yield* setChannel(agent, connection.id)
              if (noSlackApp) yield* removeChannel(agent)
            }),
          )
        })
      }),
    )
    deps.out(`updated agent ${agent}`)
  },
  'agent stop': async ({ options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, options.agent)
    await withDb(home.path, addControlRequest({ kind: 'stop', agent }))
    deps.out(`requested to stop every conversation of agent ${agent}`)
  },
  'conversation stop': async ({ options, ctx: { deps, home } }) => {
    const { agent, conversation } = await findConversation(home.path, options)
    await withDb(
      home.path,
      addControlRequest({ kind: 'stop', agent, conversationId: conversation.id }),
    )
    deps.out(`requested to stop ${describeConversation(options)}`)
  },
  'conversation reset': async ({ options, ctx: { deps, home } }) => {
    const { agent, conversation } = await findConversation(home.path, options)
    const session = await withDb(home.path, findSession(conversation.id))
    if (!session) throw new UserError(`${describeConversation(options)} has no session to reset`)
    await withDb(
      home.path,
      addControlRequest({
        kind: 'reset',
        agent,
        conversationId: conversation.id,
        sessionId: session.id,
      }),
    )
    deps.out(`requested to reset ${describeConversation(options)}`)
  },
  'memory backups': async ({ options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, options.agent)
    for (const name of await listBackups(agentDir(home.path, agent))) deps.out(name)
  },
  'memory restore': async ({ options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, options.agent)
    const name = options.backup ?? ''
    const before = await restoreMemory(agentDir(home.path, agent), name, Date.now()).catch(
      (e: unknown) => {
        throw new UserError(e instanceof Error ? e.message : String(e))
      },
    )
    deps.out(
      `restored the memory of ${agent} from ${name}; the memory before it is kept as ${before}`,
    )
  },
  'access set': async ({ options, ctx: { deps, home } }) => {
    const agent = options.agent ?? defaultAgent
    const level = options.access
    const conversation = options.conversation ?? ''
    if (conversation.startsWith('D'))
      throw new UserError(`${conversation} is a DM; its access is always the user only`)
    if (!(await readSettings(home.path)).agents.some((a) => a.name === agent))
      throw new UserError(`no agent named ${agent}`)
    await withDb(
      home.path,
      setAccess(
        { channel: slackChannelName, agent, room: conversation },
        level === 'user' || level === 'everyone' ? level : undefined,
      ),
    )
    deps.out(`access of agent ${agent} in ${conversation}: ${level}`)
  },
  'style set': async ({ options, ctx: { deps, home } }) => {
    const agent = options.agent ?? defaultAgent
    const conversation = options.conversation ?? ''
    if (!(await readSettings(home.path)).agents.some((a) => a.name === agent))
      throw new UserError(`no agent named ${agent}`)
    const style = options.style === 'timeline' ? 'timeline' : 'threads'
    await withDb(
      home.path,
      setStyle(
        { channel: slackChannelName, agent, room: conversation },
        style,
        conversation.startsWith('D') ? 'dm' : 'channel',
      ),
    )
    deps.out(`style of agent ${agent} in ${conversation}: ${style}`)
  },
  'access list': async ({ ctx: { deps, home } }) => {
    // DM の利用許可はいつも利用者のみなので、一覧に載せない。
    for (const row of await withDb(home.path, listAccess))
      if (row.kind === 'channel') deps.out([row.agent, row.room, row.access].join('\t'))
  },
  migrate: async ({ ctx: { deps, home } }) => {
    if (deps.origin.kind === 'release') throw new UserError('use kurumi update in production')
    if (lockSupported && isRunning(home.path)) throw new UserError('stop the host before migrating')
    await migrateHome(home.path)
    deps.out('migrated')
    await migrateStore(home, deps.places)
  },
  'slack create-app': async ({ options, ctx: { deps } }) => {
    const agent = options.agent ?? defaultAgent
    const url = createAppUrl(options.name ?? agent)
    deps.out(url)
    await deps.openUrl(url)
  },
  'launch-agent install': async ({ ctx: { deps, home } }) => {
    releaseOnly(deps, home)
    requireDb(home.path)
    await installLaunchAgent(deps.system, {
      places: deps.places,
      home: home.path,
      label: hostLabel(home.id),
      slackApiBase: process.env.KURUMI_SLACK_API_BASE,
    })
    deps.out(`installed ${hostLabel(home.id)}`)
  },
  'launch-agent remove': async ({ ctx: { deps, home } }) => {
    releaseOnly(deps, home)
    await removeLaunchAgent(deps.system, deps.places, hostLabel(home.id))
    deps.out(`removed ${hostLabel(home.id)}`)
  },
  update: ({ options, ctx: { deps } }) =>
    update(deps.system, deps.origin, deps.places, {
      rev: options.commit ?? 'origin/main',
      flags: flagsOf(options),
    }),
  __install: ({ args: [commit = ''], options, ctx: { deps } }) =>
    installRelease({ ...deps, homePath: deps.places.productionHome }, commit, flagsOf(options)),
  'completion zsh': async ({ ctx: { deps } }) => {
    deps.out(zshScript.trimEnd())
  },
  'image prepare': async ({ options, ctx: { deps } }) => {
    const id = await prepareImage(deps.system, agentContainerDir, {
      rebuild: options.rebuild === 'true',
    })
    deps.out(`${agentImageTag(join(agentContainerDir, 'Dockerfile'))}\t${id}`)
    const connectorId = await prepareImage(deps.system, connectorContainerDir, {
      rebuild: options.rebuild === 'true',
      tag: connectorImageTag(),
    })
    deps.out(`${connectorImageTag()}\t${connectorId}`)
  },
}

const isCommandId = (id: string): id is CommandId => id in commands

/** 0 成功、1 失敗、2 使い方の誤り */
export const runCli = async (argv: readonly string[], deps: CliDeps): Promise<number> => {
  try {
    const id = Object.keys(commands)
      .filter(isCommandId)
      .find((c) => commands[c].words.every((w, i) => argv[i] === w))
    if (!id) throw new UsageError(`unknown command ${argv.join(' ')}`.trim())
    if (id === '__complete') {
      for (const line of completeIn(argv.slice(1), deps)) deps.out(line)
      return 0
    }
    const spec: CommandSpec = commands[id]
    const { args, options, lists } = parseCommand(spec, argv.slice(spec.words.length))
    const home =
      spec.access === 'none'
        ? undefined
        : openHome(
            homePathOf(deps.origin, deps.places, deps.homeOverride),
            deps.origin,
            deps.places,
            'create',
          )
    const noHome = () => {
      throw new Error(`kurumi ${spec.words.join(' ')} does not open a Kurumi Home`)
    }
    const updateFd =
      spec.access === 'write' && home && lockSupported ? holdUpdateLock(home.path) : undefined
    try {
      if (updateFd !== undefined && home && deps.origin.kind === 'release')
        assertSameRelease(home.path, deps.origin.commit)
      const code = await handlers[id]({
        args,
        options,
        lists,
        ctx: {
          deps,
          get home() {
            return home ?? noHome()
          },
        },
      })
      return code ?? 0
    } finally {
      if (updateFd !== undefined) release(updateFd)
    }
  } catch (e) {
    if (e instanceof UsageError) {
      deps.err(`${e.message}\n${usage}`)
      return 2
    }
    deps.err(e instanceof Error ? e.message : String(e))
    return 1
  }
}

const readHidden = (prompt: string) =>
  new Promise<string>((resolve) => {
    let value = ''
    process.stderr.write(`${prompt}: `)
    process.stdin.setRawMode(true)
    process.stdin.setEncoding('utf8')
    process.stdin.resume()
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          process.stdin.setRawMode(false)
          process.exit(130)
        }
        if (ch === '\r' || ch === '\n') {
          process.stdin.off('data', onData)
          process.stdin.setRawMode(false)
          process.stdin.pause()
          process.stderr.write('\n')
          return resolve(value)
        }
        value = ch === '\u007f' ? value.slice(0, -1) : value + ch
      }
    }
    process.stdin.on('data', onData)
  })

const confirm = async (question: string) => {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim())
  } finally {
    rl.close()
  }
}

const readValues = async (questions: readonly string[]) => {
  if (!process.stdin.isTTY)
    return (await Bun.stdin.text()).split('\n').map((l) => l.replace(/\r$/, ''))
  const values: string[] = []
  for (const q of questions) values.push(await readHidden(q))
  return values
}

const connectorSandboxOf = (image: string) =>
  dockerConnectorSandbox({
    image,
    label: 'kurumi.connector-declare',
    user: `${process.getuid!()}:${process.getgid!()}`,
  })

if (import.meta.main) {
  process.exit(
    await runCli(process.argv.slice(2), {
      ...detectEntry(),
      system: realSystem,
      fetch: routeSlack(process.env.KURUMI_SLACK_API_BASE ?? defaultApiBase, fetch),
      ...(process.stdin.isTTY && { confirm }),
      readValues,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      openUrl: async (url) => {
        if ((await Bun.spawn(['open', url]).exited) !== 0)
          throw new Error('could not open the browser')
      },
      declareConnector: (connector, image, mount) =>
        connectorSandboxOf(image).declare(connector, { ...(mount && { mount }) }),
      fetchConnector: ({ image, ...o }) => connectorSandboxOf(image).fetch(o),
    }),
  )
}
