import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { agentConfigDir } from '@kurumi/agent-runtime/paths'
import type { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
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
import {
  agentDir,
  caDir,
  hostLockPath,
  hostLogPath,
  instanceDbPath,
  instanceDir,
  instanceNames,
  instructionsPath,
} from './paths.ts'

export const defaultAgent = 'kurumi'

// スキルとサブエージェントの名前は `<name>:<名前>` になるので、置き場所の名前によらず固定する。
const pluginManifest = `${JSON.stringify({ name: 'agent' }, null, 2)}\n`

/** 置き場所が無いときだけ作り、利用者が書き換えた設定には触れない */
const ensureAgentConfig = (dir: string, claudeMd: string) => {
  if (existsSync(dir)) return
  const partial = `${dir}.partial`
  rmSync(partial, { recursive: true, force: true })
  mkdirSync(join(partial, '.claude-plugin'), { recursive: true })
  writeFileSync(join(partial, '.claude-plugin', 'plugin.json'), pluginManifest)
  writeFileSync(join(partial, 'CLAUDE.md'), claudeMd)
  renameSync(partial, dir)
}

// 戻したときに前の Release が読めるよう、instructions.md は消さずに残す。
const migrateAgentConfigs = (home: string, name: string) => {
  const agents = join(instanceDir(home, name), 'agents')
  if (!existsSync(agents)) return
  for (const agent of readdirSync(agents, { withFileTypes: true })) {
    if (!agent.isDirectory()) continue
    const instructions = instructionsPath(home, name, agent.name)
    ensureAgentConfig(
      agentConfigDir(agentDir(home, name, agent.name)),
      existsSync(instructions) ? readFileSync(instructions, 'utf8') : '',
    )
  }
}

/** DB と Agent の設定の置き場所を、このコードの形にする */
export const migrateInstance = async (home: string, name: string) => {
  await migrateDb(instanceDbPath(home, name))
  migrateAgentConfigs(home, name)
}

export const existingInstance = (home: string, name: string) => {
  // `.` や `..` は置き場所の外を指し、remove がほかの Instance や台帳ごと消す。
  if (!nameRule.test(name) || !existsSync(instanceDir(home, name)))
    throw new UserError(`no instance named ${name}`)
}

/** 足した Agent の置き場所と、空の設定の置き場所を作る。起動は設定の置き場所の無い Agent で止まる */
export const ensureAgentDir = (home: string, instance: string, agent: string) => {
  mkdirSync(agentDir(home, instance, agent), { recursive: true })
  ensureAgentConfig(agentConfigDir(agentDir(home, instance, agent)), '')
}

export const withInstanceDb = <A, E>(
  home: string,
  name: string,
  effect: Effect.Effect<A, E, InstanceDb | AgentRuntimeDb>,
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
    for (const dir of [caDir(home, name), dirname(hostLogPath(home, name))])
      mkdirSync(dir, { recursive: true })
    for (const agent of source.agents) {
      mkdirSync(agentDir(home, name, agent.name), { recursive: true })
      const config = agentConfigDir(agentDir(home, name, agent.name))
      const copied = from && agentConfigDir(agentDir(home, from, agent.name))
      if (copied && existsSync(copied)) cpSync(copied, config, { recursive: true })
      else ensureAgentConfig(config, '')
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
    await migrateInstance(home, name)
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
