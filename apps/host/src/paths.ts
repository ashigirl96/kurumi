import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { nameRule } from './names.ts'

export const instanceDir = (home: string, instance: string) => join(home, 'instances', instance)

export const agentDir = (home: string, instance: string, agent: string) =>
  join(instanceDir(home, instance), 'agents', agent)

export const instructionsPath = (home: string, instance: string, agent: string) =>
  join(agentDir(home, instance, agent), 'instructions.md')

export const caDir = (home: string, instance: string) => join(instanceDir(home, instance), 'ca')

export const hostLogPath = (home: string, instance: string) =>
  join(instanceDir(home, instance), 'logs', 'host.log')

export const hostLockPath = (home: string, instance: string) =>
  join(instanceDir(home, instance), 'host.lock')

export const homeRecordPath = (home: string) => join(home, 'home.json')

export const connectionsDbPath = (home: string) => join(home, 'connections.db')

export const updateLockPath = (home: string) => join(home, 'update.lock')

export const instanceDbPath = (home: string, instance: string) =>
  join(instanceDir(home, instance), 'kurumi.db')

export const imageRecordPath = (home: string, commit: string) => join(home, 'images', commit)

/** `account` は Slack が答えた `<team>-<bot>` */
export const slackLockPath = (locks: string, account: string) =>
  join(locks, `slack-${account}.lock`)

export const instanceNames = (home: string) => {
  const dir = join(home, 'instances')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && nameRule.test(e.name))
    .map((e) => e.name)
    .toSorted()
}
