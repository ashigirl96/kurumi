import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  InstanceDb,
  assignCredential,
  ensureAgent,
  getSlackConnection,
  listAgentCredentials,
  listAgents,
  updateAgent,
} from '@kurumi/instance/store'
import { Effect } from 'effect'

import { nameRule } from './credentials/ops.ts'
import { UserError } from './credentials/values.ts'
import { dbLayer } from './db.ts'
import { lockSupported, release, tryLock } from './lock.ts'

export const defaultAgent = 'kurumi'

export const instanceDir = (home: string, name: string) => join(home, 'instances', name)
const agentDir = (home: string, instance: string, agent: string) =>
  join(instanceDir(home, instance), 'agents', agent)

export const existingInstance = (home: string, name: string) => {
  if (!existsSync(instanceDir(home, name))) throw new UserError(`no instance named ${name}`)
}

export const withInstanceDb = <A, E>(
  home: string,
  name: string,
  effect: Effect.Effect<A, E, InstanceDb>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(dbLayer(join(instanceDir(home, name), 'kurumi.db')))),
  )

/** host.lock が取れれば止まっている。取れなければ動いている。 */
export const isRunning = (home: string, name: string) => {
  const fd = tryLock(join(instanceDir(home, name), 'host.lock'))
  if (fd === undefined) return true
  release(fd)
  return false
}

export const listInstances = (home: string) => {
  const dir = join(home, 'instances')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .toSorted()
    .map((name) => ({ name, running: lockSupported && isRunning(home, name) }))
}

export const createInstance = async (home: string, name: string, from?: string) => {
  if (!nameRule.test(name)) throw new UserError(`invalid name ${name}`)
  if (existsSync(instanceDir(home, name))) throw new UserError(`instance ${name} already exists`)
  if (from !== undefined) existingInstance(home, from)
  const source =
    from === undefined
      ? {
          agents: [{ name: defaultAgent, model: null, gitName: null, gitEmail: null }],
          assignments: [],
        }
      : await withInstanceDb(
          home,
          from,
          Effect.all({ agents: listAgents, assignments: listAgentCredentials }),
        )
  try {
    for (const dir of ['ca', 'logs'])
      mkdirSync(join(instanceDir(home, name), dir), { recursive: true })
    for (const agent of source.agents) {
      mkdirSync(agentDir(home, name, agent.name), { recursive: true })
      const instructions = from && join(agentDir(home, from, agent.name), 'instructions.md')
      if (instructions && existsSync(instructions))
        cpSync(instructions, join(agentDir(home, name, agent.name), 'instructions.md'))
      else writeFileSync(join(agentDir(home, name, agent.name), 'instructions.md'), '')
    }
    await withInstanceDb(
      home,
      name,
      Effect.gen(function* () {
        for (const a of source.agents) {
          yield* ensureAgent(a.name)
          yield* updateAgent(a.name, { model: a.model, gitName: a.gitName, gitEmail: a.gitEmail })
        }
        for (const c of source.assignments)
          yield* assignCredential(c.agent, c.purpose, c.credentialId)
      }),
    )
  } catch (e) {
    rmSync(instanceDir(home, name), { recursive: true, force: true })
    throw e
  }
}

export const removeInstance = (home: string, name: string) => {
  existingInstance(home, name)
  const fd = tryLock(join(instanceDir(home, name), 'host.lock'))
  if (fd === undefined) throw new UserError(`instance ${name} is running`)
  try {
    rmSync(instanceDir(home, name), { recursive: true, force: true })
  } finally {
    release(fd)
  }
}

export const readInstance = (home: string, name: string) => {
  existingInstance(home, name)
  return withInstanceDb(
    home,
    name,
    Effect.all({
      agents: listAgents,
      assignments: listAgentCredentials,
      slack: getSlackConnection,
    }),
  )
}
