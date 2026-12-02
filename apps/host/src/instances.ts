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
import { exclusive } from '@kurumi/connections/store'
import { exportPolicy, importPolicy, listAssignments } from '@kurumi/instance/assignment'
import { listEgressHosts } from '@kurumi/instance/egress'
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

import { withStore } from './connection-store.ts'
import { locked } from './credentials/ledger.ts'
import { UserError } from './credentials/values.ts'
import { dbLayer, migrateDb } from './db.ts'
import type { KurumiHome, Places } from './home.ts'
import { isRunning, tryHostLock } from './host-lock.ts'
import { lockSupported, release } from './lock.ts'
import { nameRule } from './names.ts'
import {
  agentDir,
  caDir,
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

export const migrateInstance = async (home: string, name: string) => {
  await migrateDb(instanceDbPath(home, name))
  migrateAgentConfigs(home, name)
}

export const existingInstance = (home: string, name: string) => {
  // `.` や `..` は置き場所の外を指し、remove がほかの Instance や台帳ごと消す。
  if (!nameRule.test(name) || !existsSync(instanceDir(home, name)))
    throw new UserError(`no instance named ${name}`)
}

/** 起動は設定の置き場所の無い Agent で止まるので、空の置き場所も作る */
export const ensureAgentDir = (home: string, instance: string, agent: string) => {
  mkdirSync(agentDir(home, instance, agent), { recursive: true })
  ensureAgentConfig(agentConfigDir(agentDir(home, instance, agent)), '')
}

export const withInstanceDb = <A, E>(
  home: string,
  name: string,
  effect: Effect.Effect<A, E, InstanceDb | AgentRuntimeDb>,
) => Effect.runPromise(effect.pipe(Effect.provide(dbLayer(instanceDbPath(home, name), 'check'))))

export const listInstances = (home: string) =>
  instanceNames(home).map((name) => ({ name, running: lockSupported && isRunning(home, name) }))

// 写す割り当てを credential remove の確かめと重ねないよう、元を読んでから書き終えるまで台帳のロックを持つ。
// 保管の書き込みロックも持ち、写す Assignment が指す Connection を消す命令と重ならないようにする。
export const createInstance = (home: KurumiHome, places: Places, name: string, from?: string) =>
  locked(home.path, () =>
    withStore(
      home,
      places,
      'create',
      exclusive(async () => {
        if (!nameRule.test(name)) throw new UserError(`invalid name ${name}`)
        if (existsSync(instanceDir(home.path, name)))
          throw new UserError(`instance ${name} already exists`)
        if (from !== undefined) existingInstance(home.path, from)
        const source =
          from === undefined
            ? {
                agents: [
                  {
                    name: defaultAgent,
                    model: null,
                    gitName: null,
                    gitEmail: null,
                    egress: 'restricted' as const,
                  },
                ],
                assignments: [],
                policy: undefined,
              }
            : await withInstanceDb(
                home.path,
                from,
                Effect.all({
                  agents: listAgents,
                  assignments: listAgentCredentials,
                  policy: exportPolicy,
                }),
              )
        try {
          for (const dir of [caDir(home.path, name), dirname(hostLogPath(home.path, name))])
            mkdirSync(dir, { recursive: true })
          for (const agent of source.agents) {
            mkdirSync(agentDir(home.path, name, agent.name), { recursive: true })
            const config = agentConfigDir(agentDir(home.path, name, agent.name))
            const copied = from && agentConfigDir(agentDir(home.path, from, agent.name))
            if (copied && existsSync(copied)) cpSync(copied, config, { recursive: true })
            else ensureAgentConfig(config, '')
          }
          await migrateDb(instanceDbPath(home.path, name))
          await withInstanceDb(
            home.path,
            name,
            Effect.gen(function* () {
              for (const a of source.agents) {
                yield* ensureAgent(a.name)
                yield* updateAgent(a.name, {
                  model: a.model,
                  gitName: a.gitName,
                  gitEmail: a.gitEmail,
                })
              }
              // Slack の app は動いている Instance の 1 つの Agent にだけ届くので写さない。
              for (const c of source.assignments.filter((a) => a.purpose !== 'slack'))
                yield* assignCredential(c.agent, c.purpose, c.credentialId)
              if (source.policy) yield* importPolicy(source.policy)
            }),
          )
        } catch (e) {
          rmSync(instanceDir(home.path, name), { recursive: true, force: true })
          throw e
        }
      }),
    ),
  )

export const removeInstance = (home: string, name: string) => {
  existingInstance(home, name)
  const fd = tryHostLock(home, name)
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
      egressHosts: listEgressHosts,
      slackUser: getSlackUser,
      policy: listAssignments,
    }),
  )
}
