import {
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
import { listAssignments } from '@kurumi/settings/assignment'
import { listEgressHosts } from '@kurumi/settings/egress'
import {
  SettingsDb,
  ensureAgent,
  getOccurrenceSlots,
  getSlackUser,
  listAgents,
  listChannels,
} from '@kurumi/settings/store'
import { Effect } from 'effect'

import { dbLayer, migrateDb } from './db.ts'
import { agentDir, caDir, dbPath, hostLogPath, instructionsPath } from './paths.ts'
import { UserError } from './user-error.ts'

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
const migrateAgentConfigs = (home: string) => {
  const agents = join(home, 'agents')
  if (!existsSync(agents)) return
  for (const agent of readdirSync(agents, { withFileTypes: true })) {
    if (!agent.isDirectory()) continue
    const instructions = instructionsPath(home, agent.name)
    ensureAgentConfig(
      agentConfigDir(agentDir(home, agent.name)),
      existsSync(instructions) ? readFileSync(instructions, 'utf8') : '',
    )
  }
}

/** 起動は設定の置き場所の無い Agent で止まるので、空の置き場所も作る */
export const ensureAgentDir = (home: string, agent: string) => {
  mkdirSync(agentDir(home, agent), { recursive: true })
  ensureAgentConfig(agentConfigDir(agentDir(home, agent)), '')
}

export const noDb = (home: string) =>
  `${home} has no DB; create it with kurumi migrate in development, or kurumi update in production`

// 無い DB を開くと空のファイルができ、照合が pending を並べるだけになる。
export const requireDb = (home: string) => {
  if (!existsSync(dbPath(home))) throw new UserError(noDb(home))
}

export const withDb = async <A, E>(
  home: string,
  effect: Effect.Effect<A, E, SettingsDb | AgentRuntimeDb>,
) => {
  requireDb(home)
  return Effect.runPromise(effect.pipe(Effect.provide(dbLayer(dbPath(home), 'check'))))
}

export const migrateHome = async (home: string) => {
  const created = !existsSync(dbPath(home))
  for (const dir of [caDir(home), dirname(hostLogPath(home))]) mkdirSync(dir, { recursive: true })
  await migrateDb(dbPath(home))
  if (created) {
    ensureAgentDir(home, defaultAgent)
    await withDb(home, ensureAgent(defaultAgent))
  }
  migrateAgentConfigs(home)
}

export const readSettings = (home: string) =>
  withDb(
    home,
    Effect.all({
      agents: listAgents,
      channels: listChannels,
      egressHosts: listEgressHosts,
      slackUser: getSlackUser,
      occurrenceSlots: getOccurrenceSlots,
      assignments: listAssignments,
    }),
  )
