import { addEgressHost, removeEgressHost, setEgress } from '@kurumi/instance/egress'
import { egressPolicies } from '@kurumi/instance/schema'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { defaultAgent, readInstance, withInstanceDb } from './instances.ts'
import { UserError } from './user-error.ts'

const agentOption = { name: 'agent', value: { kind: 'text' } } as const
const hostOption = { name: 'host', value: { kind: 'text' }, required: true } as const

export const egressCommands = {
  'egress set': {
    words: ['egress', 'set'],
    args: [{ name: 'instance', value: { kind: 'instance' } }],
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
    args: [{ name: 'instance', value: { kind: 'instance' } }],
    options: [agentOption, hostOption],
    access: 'write',
  },
  'egress disallow': {
    words: ['egress', 'disallow'],
    args: [{ name: 'instance', value: { kind: 'instance' } }],
    options: [agentOption, hostOption],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

/** `egress set` と `instance show` が出す、Egress Policy の保証の外 */
export const egressLimits = [
  'An egress policy narrows where the agent can connect; it does not fully prevent exfiltration.',
  'Features that run on the model provider side (web fetch, MCP connections) are outside this guarantee.',
  'Web search is not restricted.',
]

const hostRule = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/

const existingAgent = async (home: string, instance: string, name: string | undefined) => {
  const agent = name ?? defaultAgent
  if (!(await readInstance(home, instance)).agents.some((a) => a.name === agent))
    throw new UserError(`no agent named ${agent} in ${instance}`)
  return agent
}

const hostOf = (value: string | undefined) => {
  const host = (value ?? '').toLowerCase()
  if (!hostRule.test(host))
    throw new UserError(`${value ?? ''} is not a host name (no port, scheme or wildcard)`)
  return host
}

export const egressHandlers = {
  'egress set': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, instance, options.agent)
    const policy = egressPolicies.find((p) => p === options.policy)
    if (!policy) throw new UserError(`--policy must be one of ${egressPolicies.join(', ')}`)
    await withInstanceDb(home.path, instance, setEgress(agent, policy))
    deps.out(`egress of agent ${agent} of ${instance} is ${policy}`)
    if (policy === 'open')
      deps.out(
        'open: traffic that does not use a Connection is not restricted (hosts, LANs and internal addresses are still refused)',
      )
    for (const line of egressLimits) deps.out(`note: ${line}`)
  },
  'egress allow': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, instance, options.agent)
    const host = hostOf(options.host)
    await withInstanceDb(home.path, instance, addEgressHost(agent, host))
    deps.out(`allowed ${host} for agent ${agent} of ${instance}`)
  },
  'egress disallow': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    const agent = await existingAgent(home.path, instance, options.agent)
    const host = hostOf(options.host)
    if (!(await withInstanceDb(home.path, instance, removeEgressHost(agent, host))))
      throw new UserError(`${host} is not allowed for agent ${agent} of ${instance}`)
    deps.out(`disallowed ${host} for agent ${agent} of ${instance}`)
  },
} satisfies Record<string, Handler>
