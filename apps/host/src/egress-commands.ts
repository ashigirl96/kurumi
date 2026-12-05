import { hostRule } from '@kurumi/connections/names'
import { defaultAgent, readSettings, withDb } from '@kurumi/home/db'
import { UserError } from '@kurumi/home/user-error'
import { addEgressHost, removeEgressHost, setEgress } from '@kurumi/settings/egress'
import { egressPolicies } from '@kurumi/settings/schema'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'

const agentOption = { name: 'agent', value: { kind: 'text' } } as const
const hostOption = { name: 'host', value: { kind: 'text' }, required: true } as const

export const egressCommands = {
  'egress set': {
    words: ['egress', 'set'],
    args: [],
    options: [
      agentOption,
      {
        name: 'policy',
        value: { kind: 'choice', values: egressPolicies },
        required: true,
      },
    ],
    access: 'write',
  },
  'egress allow': {
    words: ['egress', 'allow'],
    args: [],
    options: [agentOption, hostOption],
    access: 'write',
  },
  'egress disallow': {
    words: ['egress', 'disallow'],
    args: [],
    options: [agentOption, hostOption],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

export const egressLimits = [
  'An egress policy narrows where the agent can connect; it does not fully prevent exfiltration.',
  'Features that run on the model provider side (web fetch, MCP connections) are outside this guarantee.',
  'Web search is not restricted.',
]

const existingAgent = async (home: string, name: string | undefined) => {
  const agent = name ?? defaultAgent
  if (!(await readSettings(home)).agents.some((a) => a.name === agent))
    throw new UserError(`no agent named ${agent}`)
  return agent
}

const hostOf = (value: string | undefined) => {
  const host = (value ?? '').toLowerCase()
  if (!hostRule.test(host))
    throw new UserError(`${value ?? ''} is not a host name (no port, scheme or wildcard)`)
  return host
}

export const egressHandlers = {
  'egress set': async ({ options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, options.agent)
    const policy = egressPolicies.find((p) => p === options.policy)
    if (!policy) throw new UserError(`--policy must be one of ${egressPolicies.join(', ')}`)
    await withDb(home.path, setEgress(agent, policy))
    deps.out(`egress of agent ${agent} is ${policy}`)
    if (policy === 'open')
      deps.out(
        'open: traffic that does not use a Connection is not restricted (hosts, LANs and internal addresses are still refused)',
      )
    for (const line of egressLimits) deps.out(`note: ${line}`)
  },
  'egress allow': async ({ options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, options.agent)
    const host = hostOf(options.host)
    await withDb(home.path, addEgressHost(agent, host))
    deps.out(`allowed ${host} for agent ${agent}`)
  },
  'egress disallow': async ({ options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, options.agent)
    const host = hostOf(options.host)
    if (!(await withDb(home.path, removeEgressHost(agent, host))))
      throw new UserError(`${host} is not allowed for agent ${agent}`)
    deps.out(`disallowed ${host} for agent ${agent}`)
  },
} satisfies Record<string, Handler>
