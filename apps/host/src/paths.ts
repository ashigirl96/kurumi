import { join } from 'node:path'

export const agentDir = (home: string, agent: string) => join(home, 'agents', agent)

export const instructionsPath = (home: string, agent: string) =>
  join(agentDir(home, agent), 'instructions.md')

export const caDir = (home: string) => join(home, 'ca')

export const hostLogPath = (home: string) => join(home, 'logs', 'host.log')

export const hostLockPath = (home: string) => join(home, 'host.lock')

export const homeRecordPath = (home: string) => join(home, 'home.json')

export const connectionsDbPath = (home: string) => join(home, 'connections.db')

export const updateLockPath = (home: string) => join(home, 'update.lock')

export const dbPath = (home: string) => join(home, 'kurumi.db')

export const imageRecordPath = (home: string, commit: string) => join(home, 'images', commit)

/** `account` は Slack が答えた `<team>-<bot>` */
export const slackLockPath = (locks: string, account: string) =>
  join(locks, `slack-${account}.lock`)
