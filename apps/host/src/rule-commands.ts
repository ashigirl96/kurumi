import { connectionNames } from '@kurumi/home/connection-store'
import { defaultAgent, readSettings, withDb } from '@kurumi/home/db'
import { UserError, positiveInt } from '@kurumi/home/user-error'
import { BadPattern, NotAssigned, addRule, listRules, removeRule } from '@kurumi/settings/judge'

import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'

const decisionChoices = ['allow', 'ask', 'deny'] as const

export const ruleCommands = {
  'rule add': {
    words: ['rule', 'add'],
    args: [{ name: 'connection', value: { kind: 'connection' } }],
    options: [
      { name: 'agent', value: { kind: 'text' } },
      { name: 'decision', value: { kind: 'choice', values: decisionChoices }, required: true },
      { name: 'method', value: { kind: 'text' }, required: true },
      { name: 'path', value: { kind: 'text' }, required: true },
      { name: 'host', value: { kind: 'text' } },
    ],
    access: 'write',
  },
  'rule list': {
    words: ['rule', 'list'],
    args: [],
    options: [
      { name: 'agent', value: { kind: 'text' } },
      { name: 'connection', value: { kind: 'connection' } },
    ],
    access: 'read',
  },
  'rule remove': {
    words: ['rule', 'remove'],
    args: [{ name: 'id', value: { kind: 'text' } }],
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
  'rule add': async ({ args: [name = ''], options, ctx: { deps, home } }) => {
    await readSettings(home.path)
    const agent = options.agent ?? defaultAgent
    const decision = decisionChoices.find((d) => d === options.decision)
    if (!decision) throw new UserError('--decision must be allow, ask or deny')
    const rule = await withDb(
      home.path,
      addRule({
        agent,
        connectionId: idOf(home.path, name),
        host: options.host ?? null,
        method: options.method ?? '',
        path: options.path ?? '',
        decision,
        source: 'cli',
      }),
    ).catch((e: unknown) => {
      if (e instanceof NotAssigned) throw new UserError(`${name} is not assigned to agent ${agent}`)
      if (e instanceof BadPattern) throw new UserError(e.reason)
      throw e
    })
    deps.out(`added rule ${rule.id}`)
  },
  'rule list': async ({ options, ctx: { deps, home } }) => {
    await readSettings(home.path)
    const names = connectionNames(home.path)
    const connectionId =
      options.connection === undefined ? undefined : idOf(home.path, options.connection)
    const rows = await withDb(
      home.path,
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
        ].join('\t'),
      )
  },
  'rule remove': async ({ args: [id = ''], ctx: { deps, home } }) => {
    await readSettings(home.path)
    const ruleId = positiveInt(id, `${id} is not a rule id`)
    if (!(await withDb(home.path, removeRule(ruleId)))) throw new UserError(`no rule ${id}`)
    deps.out(`removed rule ${id}`)
  },
} satisfies Record<string, Handler>
