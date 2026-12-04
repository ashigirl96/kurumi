import { existsSync } from 'node:fs'

import { nameRule } from '@kurumi/connections/names'
import { findSlackApp, openSlackConfig } from '@kurumi/connections/slack-config'
import { listConnections } from '@kurumi/connections/store'
import { addAssignment, listAssignments } from '@kurumi/settings/assignment'
import { SettingsDb, ensureAgent, updateAgent } from '@kurumi/settings/store'
import { Effect } from 'effect'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { withStoreRun } from './connection-store.ts'
import { defaultAgent, ensureAgentDir, readSettings, requireDb, withDb } from './home-db.ts'
import { agentDir, connectionsDbPath } from './paths.ts'
import { readIcon } from './slack-commands.ts'
import { createSlackApp, removeSlackAgent } from './slack-provision.ts'
import { UserError } from './user-error.ts'

const text = { kind: 'text' } as const

export const agentCommands = {
  'agent create': {
    words: ['agent', 'create'],
    args: [{ name: 'name', value: { kind: 'new' } }],
    options: [
      { name: 'from', value: text },
      { name: 'icon', value: text },
      { name: 'no-slack-app', value: 'flag' },
    ],
    access: 'write',
  },
  'agent remove': {
    words: ['agent', 'remove'],
    args: [{ name: 'name', value: text }],
    options: [{ name: 'yes', value: 'flag', required: true }],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

const applied =
  'a running Host picks this up within a few seconds; a stopped Host picks it up when it starts'

export const agentHandlers = {
  'agent create': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    requireDb(home.path)
    if (!nameRule.test(name)) throw new UserError(`invalid agent name ${name}`)
    const from = options.from ?? defaultAgent
    const icon = readIcon(options.icon)
    const noSlackApp = options['no-slack-app'] === 'true'
    const settings = await readSettings(home.path)
    const existing = settings.agents.some((a) => a.name === name)
    await withStoreRun(home, deps.places, 'create', async (run) => {
      const hasToken =
        existsSync(connectionsDbPath(home.path)) && (await run(openSlackConfig)) !== undefined
      const wantsApp = !noSlackApp && hasToken
      if (existing && (!wantsApp || settings.channels.some((c) => c.agent === name)))
        throw new UserError(`agent ${name} already exists`)
      const leftover = !existing && (await run(findSlackApp({ agent: name })))
      if (leftover)
        throw new UserError(
          `agent ${name} has the record of the Slack app ${leftover.appId} from a removal that did not finish; finish it first: kurumi agent remove ${name} --yes`,
        )
      if (!existing) {
        const source = settings.agents.find((a) => a.name === from)
        if (!source) throw new UserError(`no agent named ${from}`)
        const models = new Set((await run(listConnections)).filter((c) => c.model).map((c) => c.id))
        const copied = (await withDb(home.path, listAssignments)).filter(
          (a) => a.agent === from && models.has(a.connectionId),
        )
        ensureAgentDir(home.path, name)
        // 1 つのトランザクションなので、作りかけの Agent（モデルの Assignment の無い Agent）は残らない。
        await withDb(
          home.path,
          Effect.gen(function* () {
            const db = yield* SettingsDb
            yield* db.transaction(() =>
              Effect.gen(function* () {
                yield* ensureAgent(name)
                yield* updateAgent(name, {
                  ...(source.model !== null && { model: source.model }),
                  ...(source.gitName !== null && { gitName: source.gitName }),
                  ...(source.gitEmail !== null && { gitEmail: source.gitEmail }),
                })
                for (const a of copied)
                  yield* addAssignment({
                    agent: name,
                    connectionId: a.connectionId,
                    defaultDecision: a.defaultDecision,
                    cli: a.cli,
                  })
              }),
            )
          }),
        )
        deps.out(`created agent ${name} from ${from}`)
      }
      if (wantsApp)
        await createSlackApp({ deps, home, run, agent: name, appName: name, icon }, deps.out)
      else if (!noSlackApp)
        deps.out(
          `no Slack app was made, because there is no Slack App Configuration Token; run kurumi slack config set, then kurumi slack create-app --agent ${name}`,
        )
      deps.out(applied)
    })
  },
  'agent remove': async ({ args: [name = ''], ctx: { deps, home } }) => {
    requireDb(home.path)
    if (name === defaultAgent)
      throw new UserError(`the default agent ${defaultAgent} cannot be removed`)
    await withStoreRun(home, deps.places, 'create', (run) =>
      removeSlackAgent({ deps, home, run, agent: name }, deps.out),
    )
    if (existsSync(agentDir(home.path, name)))
      deps.out(`kept the workspace and memory of agent ${name} at ${agentDir(home.path, name)}`)
    deps.out(applied)
  },
} satisfies Record<string, Handler>
