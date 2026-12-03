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
import { agentContainerDir, agentImageTag } from '@kurumi/agent-runtime/sandbox'
import {
  findSession,
  findThread,
  listAccess,
  setAccess,
  setStyle,
} from '@kurumi/agent-runtime/store'
import { assignCredential, ensureAgent, setSlackUser, updateAgent } from '@kurumi/instance/store'
import { defaultApiBase, slackChannelName } from '@kurumi/slack-channel/deliver'
import { Effect } from 'effect'

import { assignmentHandlers } from './assignment-commands.ts'
import type { CliDeps, Handler } from './cli-types.ts'
import { type CommandId, type CommandSpec, commands, credentialKinds } from './commands.ts'
import { completeIn } from './complete.ts'
import { zshScript } from './completion.ts'
import { connectionHandlers } from './connection-commands.ts'
import { connectionNames, migrateStore } from './connection-store.ts'
import { connectorHandlers } from './connector-commands.ts'
import { bunKeychain } from './credentials/keychain.ts'
import { type CredentialKind, locked, readLedger } from './credentials/ledger.ts'
import {
  addCredential,
  listCredentials,
  removeCredential,
  replaceCredential,
} from './credentials/ops.ts'
import { UserError, prompts } from './credentials/values.ts'
import { egressHandlers, egressLimits } from './egress-commands.ts'
import { type KurumiHome, detectEntry, homePathOf, openHome } from './home.ts'
import { assertSameRelease } from './host-lock.ts'
import { prepareImage } from './image.ts'
import { installRelease } from './install.ts'
import {
  createInstance,
  defaultAgent,
  ensureAgentDir,
  existingInstance,
  listInstances,
  migrateInstances,
  readInstance,
  removeInstance,
  withInstanceDb,
} from './instances.ts'
import { installLaunchAgent, labelOf, removeLaunchAgent } from './launch-agent.ts'
import { lockSupported, release } from './lock.ts'
import { nameRule } from './names.ts'
import { oauthHandlers } from './oauth-commands.ts'
import { agentDir } from './paths.ts'
import { type InstallFlags, update } from './release.ts'
import { ruleHandlers } from './rule-commands.ts'
import { createAppUrl } from './slack-app.ts'
import { realSystem } from './system.ts'
import { holdUpdateLock } from './update-lock.ts'

export type { CliDeps } from './cli-types.ts'

class UsageError extends Error {}

const envOf = (deps: CliDeps, home: KurumiHome) => ({
  home: home.path,
  keychain: deps.keychain,
  slackApiBase: deps.slackApiBase,
})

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
        spec.options.map((o) => [o.name, { type: o.value === 'flag' ? 'boolean' : 'string' }]),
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
  for (const o of spec.options) {
    const raw = parsed.values[o.name]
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
  return { args, options }
}

const assigned = (home: string, name: string, kind: CredentialKind) => {
  const record = readLedger(home).find((r) => r.name === name)
  if (!record) throw new UserError(`no credential named ${name}`)
  if (record.kind !== kind)
    throw new UserError(`credential ${name} is a ${record.kind} credential, not ${kind}`)
  return record.id
}

const releaseOnly = (deps: CliDeps, home: KurumiHome, name: string) => {
  if (deps.origin.kind !== 'release')
    throw new UserError('launch agents run releases; run this from an installed release')
  if (home.path !== deps.places.productionHome)
    throw new UserError(
      `launch agents run the production home ${deps.places.productionHome}, not ${home.path}; unset KURUMI_HOME`,
    )
  if (!nameRule.test(name)) throw new UserError(`invalid name ${name}`)
}

const flagsOf = (options: Record<string, string | undefined>): InstallFlags => ({
  now: options.now === 'true',
  rebuildImage: options['rebuild-image'] === 'true',
  adopt: options.adopt === 'true',
})

const day = (iso: string) => iso.slice(0, 10)

const existingAgent = async (home: string, instance: string, name: string | undefined) => {
  const agent = name ?? defaultAgent
  if (!(await readInstance(home, instance)).agents.some((a) => a.name === agent))
    throw new UserError(`no agent named ${agent} in ${instance}`)
  return agent
}

const describeConversation = (options: { conversation?: string; thread?: string }) =>
  options.thread === undefined
    ? `conversation ${options.conversation}`
    : `thread ${options.thread} of conversation ${options.conversation}`

const findConversation = async (
  home: string,
  instance: string,
  options: { agent?: string; conversation?: string; thread?: string },
) => {
  const agent = await existingAgent(home, instance, options.agent)
  const conversation = await withInstanceDb(
    home,
    instance,
    findThread(
      { channel: slackChannelName, agent, room: options.conversation ?? '' },
      options.thread ?? '',
    ),
  )
  if (!conversation) throw new UserError(`no ${describeConversation(options)} of agent ${agent}`)
  return { agent, conversation }
}

const handlers: { [K in Exclude<CommandId, '__complete'>]: Handler } = {
  ...connectionHandlers,
  ...connectorHandlers,
  ...oauthHandlers,
  ...assignmentHandlers,
  ...ruleHandlers,
  ...egressHandlers,
  'credential add': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    const kind = credentialKinds.find((k) => k === options.kind)
    if (!kind) throw new UsageError('--kind is required')
    const input = await deps.readValues(prompts[kind])
    await addCredential(envOf(deps, home), {
      name,
      kind,
      expiresAt: options.expires,
      values: input,
    })
    deps.out(`added ${name} (${kind})`)
  },
  'credential list': async ({ ctx: { deps, home } }) => {
    for (const { record: r, status } of await listCredentials(envOf(deps, home)))
      deps.out(
        [r.name, r.kind, day(r.createdAt), day(r.updatedAt), r.expiresAt ?? '-', status].join('\t'),
      )
  },
  'credential replace': async ({ args: [name = ''], ctx: { deps, home } }) => {
    const kind = readLedger(home.path).find((r) => r.name === name)?.kind
    if (!kind) throw new UserError(`no credential named ${name}`)
    await replaceCredential(envOf(deps, home), name, await deps.readValues(prompts[kind]))
    deps.out(`replaced ${name}`)
  },
  'credential remove': async ({ args: [name = ''], ctx: { deps, home } }) => {
    await removeCredential(envOf(deps, home), name)
    deps.out(`removed ${name}`)
  },
  'instance create': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    await createInstance(home, deps.places, name, options.from)
    deps.out(`created ${name}`)
  },
  'instance list': async ({ ctx: { deps, home } }) => {
    for (const i of listInstances(home.path))
      deps.out(`${i.name}\t${i.running ? 'running' : 'stopped'}`)
  },
  'instance show': async ({ args: [name = ''], ctx: { deps, home } }) => {
    const { agents, assignments, egressHosts, slackUser, policy } = await readInstance(
      home.path,
      name,
    )
    const connections = connectionNames(home.path)
    const names = new Map(readLedger(home.path).map((r) => [r.id, r.name]))
    const label = (id: string) => names.get(id) ?? `${id} (not in the ledger)`
    for (const a of agents) {
      deps.out(`agent ${a.name}`)
      deps.out(`  model: ${a.model ?? '-'}`)
      deps.out(`  git: ${a.gitName ?? '-'} <${a.gitEmail ?? '-'}>`)
      for (const c of assignments.filter((x) => x.agent === a.name && x.purpose === 'slack'))
        deps.out(`  ${c.purpose} credential: ${label(c.credentialId)}`)
      for (const p of policy.filter((x) => x.agent === a.name))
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
    for (const line of egressLimits) deps.out(`note: ${line}`)
  },
  'instance set': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    existingInstance(home.path, name)
    await withInstanceDb(home.path, name, setSlackUser(options['slack-user'] ?? ''))
    deps.out(`updated ${name}`)
  },
  'instance remove': async ({ args: [name = ''], ctx: { deps, home } }) => {
    removeInstance(home.path, name)
    deps.out(`removed ${name}`)
  },
  'agent set': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    existingInstance(home.path, instance)
    const agent = options.agent ?? defaultAgent
    if (!nameRule.test(agent)) throw new UserError(`invalid agent name ${agent}`)
    // credential remove は台帳のロックの中で割り当てを確かめるので、台帳を読んでから割り当てを書くまで同じロックを持つ。
    await locked(home.path, async () => {
      const slackApp = options['slack-credential']
      const slackId = slackApp && assigned(home.path, slackApp, 'slack')
      const owner = (await readInstance(home.path, instance)).assignments.find(
        (a) => a.purpose === 'slack' && a.credentialId === slackId && a.agent !== agent,
      )
      if (owner) throw new UserError(`${slackApp} is already the Slack app of agent ${owner.agent}`)
      ensureAgentDir(home.path, instance, agent)
      await withInstanceDb(
        home.path,
        instance,
        Effect.gen(function* () {
          yield* ensureAgent(agent)
          yield* updateAgent(agent, {
            ...(options.model !== undefined && { model: options.model }),
            ...(options['git-name'] !== undefined && { gitName: options['git-name'] }),
            ...(options['git-email'] !== undefined && { gitEmail: options['git-email'] }),
          })
          if (slackId) yield* assignCredential(agent, 'slack', slackId)
        }),
      )
    })
    deps.out(`updated agent ${agent} of ${instance}`)
  },
  'agent stop': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, instance, options.agent)
    await withInstanceDb(home.path, instance, addControlRequest({ kind: 'stop', agent }))
    deps.out(`requested to stop every conversation of agent ${agent}`)
  },
  'conversation stop': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const { agent, conversation } = await findConversation(home.path, instance, options)
    await withInstanceDb(
      home.path,
      instance,
      addControlRequest({ kind: 'stop', agent, conversationId: conversation.id }),
    )
    deps.out(`requested to stop ${describeConversation(options)}`)
  },
  'conversation reset': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const { agent, conversation } = await findConversation(home.path, instance, options)
    const session = await withInstanceDb(home.path, instance, findSession(conversation.id))
    if (!session) throw new UserError(`${describeConversation(options)} has no session to reset`)
    await withInstanceDb(
      home.path,
      instance,
      addControlRequest({
        kind: 'reset',
        agent,
        conversationId: conversation.id,
        sessionId: session.id,
      }),
    )
    deps.out(`requested to reset ${describeConversation(options)}`)
  },
  'memory backups': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, instance, options.agent)
    for (const name of await listBackups(agentDir(home.path, instance, agent))) deps.out(name)
  },
  'memory restore': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, instance, options.agent)
    const name = options.backup ?? ''
    const before = await restoreMemory(
      agentDir(home.path, instance, agent),
      name,
      Date.now(),
    ).catch((e: unknown) => {
      throw new UserError(e instanceof Error ? e.message : String(e))
    })
    deps.out(
      `restored the memory of ${agent} from ${name}; the memory before it is kept as ${before}`,
    )
  },
  'access set': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const agent = options.agent ?? defaultAgent
    const level = options.access
    const conversation = options.conversation ?? ''
    if (conversation.startsWith('D'))
      throw new UserError(`${conversation} is a DM; its access is always the user only`)
    if (!(await readInstance(home.path, instance)).agents.some((a) => a.name === agent))
      throw new UserError(`no agent named ${agent} in ${instance}`)
    await withInstanceDb(
      home.path,
      instance,
      setAccess(
        { channel: slackChannelName, agent, room: conversation },
        level === 'user' || level === 'everyone' ? level : undefined,
      ),
    )
    deps.out(`access of agent ${agent} in ${conversation}: ${level}`)
  },
  'style set': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const agent = options.agent ?? defaultAgent
    const conversation = options.conversation ?? ''
    if (conversation.startsWith('D'))
      throw new UserError(`${conversation} is a DM; its style is always timeline`)
    if (!(await readInstance(home.path, instance)).agents.some((a) => a.name === agent))
      throw new UserError(`no agent named ${agent} in ${instance}`)
    const style = options.style === 'timeline' ? 'timeline' : 'threads'
    await withInstanceDb(
      home.path,
      instance,
      setStyle({ channel: slackChannelName, agent, room: conversation }, style),
    )
    deps.out(`style of agent ${agent} in ${conversation}: ${style}`)
  },
  'access list': async ({ args: [instance = ''], ctx: { deps, home } }) => {
    existingInstance(home.path, instance)
    // DM の利用許可はいつも利用者のみなので、一覧に載せない。
    for (const row of await withInstanceDb(home.path, instance, listAccess))
      if (row.kind === 'channel') deps.out([row.agent, row.room, row.access].join('\t'))
  },
  migrate: async ({ ctx: { deps, home } }) => {
    if (deps.origin.kind === 'release') throw new UserError('use kurumi update in production')
    for (const name of await migrateInstances(home.path)) deps.out(`migrated ${name}`)
    await migrateStore(home, deps.places)
  },
  'slack create-app': async ({ options, ctx: { deps } }) => {
    const agent = options.agent ?? defaultAgent
    const url = createAppUrl(options.name ?? agent)
    deps.out(url)
    await deps.openUrl(url)
  },
  'launch-agent install': async ({ args: [name = ''], ctx: { deps, home } }) => {
    releaseOnly(deps, home, name)
    existingInstance(home.path, name)
    await installLaunchAgent(deps.system, {
      places: deps.places,
      home: home.path,
      instance: name,
      slackApiBase: process.env.KURUMI_SLACK_API_BASE,
    })
    deps.out(`installed ${labelOf(name)}`)
  },
  'launch-agent remove': async ({ args: [name = ''], ctx: { deps, home } }) => {
    releaseOnly(deps, home, name)
    await removeLaunchAgent(deps.system, deps.places, name)
    deps.out(`removed ${labelOf(name)}`)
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
    const { args, options } = parseCommand(spec, argv.slice(spec.words.length))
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
      keychain: bunKeychain,
      system: realSystem,
      slackApiBase: process.env.KURUMI_SLACK_API_BASE ?? defaultApiBase,
      fetch,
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
