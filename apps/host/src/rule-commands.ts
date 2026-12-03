import { BadPattern, NotAssigned, addRule, listRules, removeRule } from '@kurumi/instance/judge'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { connectionNames } from './connection-store.ts'
import { defaultAgent, readInstance, withInstanceDb } from './instances.ts'
import { UserError } from './user-error.ts'

const decisionChoices = ['allow', 'ask', 'deny'] as const

export const ruleCommands = {
  'rule add': {
    words: ['rule', 'add'],
    args: [
      { name: 'instance', value: { kind: 'instance' } },
      { name: 'connection', value: { kind: 'connection' } },
    ],
    options: [
      { name: 'agent', value: { kind: 'text' } },
      { name: 'decision', value: { kind: 'choice', values: decisionChoices }, required: true },
      { name: 'method', value: { kind: 'text' } },
      { name: 'path', value: { kind: 'text' } },
      { name: 'host', value: { kind: 'text' } },
      // MCP の Route の材料。どちらかを付けると、--method は POST、--path は /** が既定になる
      { name: 'rpc', value: { kind: 'text' } },
      { name: 'tool', value: { kind: 'text' } },
    ],
    access: 'write',
  },
  'rule list': {
    words: ['rule', 'list'],
    args: [{ name: 'instance', value: { kind: 'instance' } }],
    options: [
      { name: 'agent', value: { kind: 'text' } },
      { name: 'connection', value: { kind: 'connection' } },
    ],
    access: 'read',
  },
  'rule remove': {
    words: ['rule', 'remove'],
    args: [
      { name: 'instance', value: { kind: 'instance' } },
      { name: 'id', value: { kind: 'text' } },
    ],
    options: [],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

const idOf = (home: string, name: string) => {
  const found = [...connectionNames(home)].find(([, n]) => n === name)?.[0]
  if (found === undefined) throw new UserError(`no connection named ${name}`)
  return found
}

export const ruleHandlers = {
  'rule add': async ({ args: [instance = '', name = ''], options, ctx: { deps, home } }) => {
    await readInstance(home.path, instance)
    const agent = options.agent ?? defaultAgent
    const decision = decisionChoices.find((d) => d === options.decision)
    if (!decision) throw new UserError('--decision must be allow, ask or deny')
    const mcp = options.rpc !== undefined || options.tool !== undefined
    const method = options.method ?? (mcp ? 'POST' : undefined)
    const path = options.path ?? (mcp ? '/**' : undefined)
    if (method === undefined || path === undefined)
      throw new UserError('--method and --path are required unless --rpc or --tool is given')
    const rule = await withInstanceDb(
      home.path,
      instance,
      addRule({
        agent,
        connectionId: idOf(home.path, name),
        host: options.host ?? null,
        method,
        path,
        rpcMethod: options.rpc ?? null,
        tool: options.tool ?? null,
        decision,
        source: 'cli',
      }),
    ).catch((e: unknown) => {
      if (e instanceof NotAssigned)
        throw new UserError(`${name} is not assigned to agent ${agent} of ${instance}`)
      if (e instanceof BadPattern) throw new UserError(e.reason)
      throw e
    })
    deps.out(`added rule ${rule.id}`)
  },
  'rule list': async ({ args: [instance = ''], options, ctx: { deps, home } }) => {
    await readInstance(home.path, instance)
    const names = connectionNames(home.path)
    const connectionId =
      options.connection === undefined ? undefined : idOf(home.path, options.connection)
    const rows = await withInstanceDb(
      home.path,
      instance,
      listRules({
        ...(options.agent !== undefined && { agent: options.agent }),
        ...(connectionId !== undefined && { connectionId }),
      }),
    )
    for (const r of rows)
      deps.out(
        [
          r.id,
          r.agent,
          names.get(r.connectionId) ?? `${r.connectionId} (not in the store)`,
          r.decision,
          r.method,
          r.host ?? '*',
          r.path,
          r.source,
          r.rpcMethod ?? '*',
          r.tool ?? '*',
        ].join('\t'),
      )
  },
  'rule remove': async ({ args: [instance = '', id = ''], ctx: { deps, home } }) => {
    await readInstance(home.path, instance)
    if (!/^[1-9][0-9]*$/.test(id)) throw new UserError(`${id} is not a rule id`)
    if (!(await withInstanceDb(home.path, instance, removeRule(Number(id)))))
      throw new UserError(`no rule ${id} in ${instance}`)
    deps.out(`removed rule ${id}`)
  },
} satisfies Record<string, Handler>
