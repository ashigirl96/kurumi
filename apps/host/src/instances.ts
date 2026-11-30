import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  InstanceDb,
  assignCredential,
  ensureAgent,
  getSlackUser,
  listAgentCredentials,
  listAgents,
  updateAgent,
} from '@kurumi/instance/store'
import { Effect } from 'effect'

import { UserError } from './credentials/values.ts'
import { dbLayer, migrateDb } from './db.ts'
import { lockSupported, release, tryLock } from './lock.ts'
import { nameRule } from './names.ts'
import { agentDir, hostLockPath, instanceDbPath, instanceDir, instanceNames } from './paths.ts'

export const defaultAgent = 'kurumi'

export const existingInstance = (home: string, name: string) => {
  // `.` や `..` は置き場所の外を指し、remove がほかの Instance や台帳ごと消す。
  if (!nameRule.test(name) || !existsSync(instanceDir(home, name)))
    throw new UserError(`no instance named ${name}`)
}

/** 指示のファイルを置く。起動は Agent ごとに `instructions.md` を読む */
export const ensureAgentDir = (home: string, instance: string, agent: string) => {
  const instructions = join(agentDir(home, instance, agent), 'instructions.md')
  if (existsSync(instructions)) return
  mkdirSync(agentDir(home, instance, agent), { recursive: true })
  writeFileSync(instructions, '')
}

export const withInstanceDb = <A, E>(
  home: string,
  name: string,
  effect: Effect.Effect<A, E, InstanceDb>,
) => Effect.runPromise(effect.pipe(Effect.provide(dbLayer(instanceDbPath(home, name), 'check'))))

export const isRunning = (home: string, name: string) => {
  const fd = tryLock(hostLockPath(home, name))
  if (fd === undefined) return true
  release(fd)
  return false
}

export const assertSameRelease = (home: string, commit: string) => {
  for (const name of instanceNames(home)) {
    if (!isRunning(home, name)) continue
    const running = readFileSync(hostLockPath(home, name), 'utf8').trim() || 'not recorded yet'
    if (running !== commit)
      throw new UserError(
        `instance ${name} runs release ${running}, but this is release ${commit}; run kurumi update or stop the instance`,
      )
  }
}

export const listInstances = (home: string) =>
  instanceNames(home).map((name) => ({ name, running: lockSupported && isRunning(home, name) }))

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
      else ensureAgentDir(home, name, agent.name)
    }
    await migrateDb(instanceDbPath(home, name))
    await withInstanceDb(
      home,
      name,
      Effect.gen(function* () {
        for (const a of source.agents) {
          yield* ensureAgent(a.name)
          yield* updateAgent(a.name, { model: a.model, gitName: a.gitName, gitEmail: a.gitEmail })
        }
        // Slack の app は動いている Instance の 1 つの Agent にだけ届くので写さない。
        for (const c of source.assignments.filter((a) => a.purpose !== 'slack'))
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
  const fd = tryLock(hostLockPath(home, name))
  if (fd === undefined) throw new UserError(`instance ${name} is running`)
  try {
    rmSync(instanceDir(home, name), { recursive: true, force: true })
  } finally {
    release(fd)
  }
}

export const migrateInstances = async (home: string) => {
  const running = instanceNames(home).filter((n) => lockSupported && isRunning(home, n))
  if (running.length > 0)
    throw new UserError(`stop ${running.join(', ')} before migrating: the host is running`)
  const migrated: string[] = []
  for (const name of instanceNames(home)) {
    await migrateDb(instanceDbPath(home, name))
    migrated.push(name)
  }
  return migrated
}

export const readInstance = (home: string, name: string) => {
  existingInstance(home, name)
  return withInstanceDb(
    home,
    name,
    Effect.all({
      agents: listAgents,
      assignments: listAgentCredentials,
      slackUser: getSlackUser,
    }),
  )
}
