import { existsSync } from 'node:fs'

import { nameRule } from '@kurumi/connections/names'
import { createAgent } from '@kurumi/home/agent-create'
import { withStoreRun } from '@kurumi/home/connection-store'
import { defaultAgent, requireDb } from '@kurumi/home/db'
import { agentDir } from '@kurumi/home/paths'
import { removeSlackAgent } from '@kurumi/home/slack-provision'
import { UserError } from '@kurumi/home/user-error'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { readIcon } from './slack-commands.ts'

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
    const creation = {
      deps,
      home,
      agent: name,
      from: options.from ?? defaultAgent,
      icon: readIcon(options.icon),
      noSlackApp: options['no-slack-app'] === 'true',
    }
    await withStoreRun(home, deps.places, 'create', (run) =>
      createAgent({ ...creation, run }, deps.out),
    )
    deps.out(applied)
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
