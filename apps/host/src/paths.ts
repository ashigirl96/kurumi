import { homedir } from 'node:os'
import { join } from 'node:path'

export const kurumiHome = () => process.env.KURUMI_HOME ?? join(homedir(), '.kurumi')

export const instanceDir = (home: string, instance: string) => join(home, 'instances', instance)

export const agentDir = (home: string, instance: string, agent: string) =>
  join(instanceDir(home, instance), 'agents', agent)

export const hostLockPath = (home: string, instance: string) =>
  join(instanceDir(home, instance), 'host.lock')

export const instanceDbPath = (home: string, instance: string) =>
  join(instanceDir(home, instance), 'kurumi.db')

export const slackLockPath = (home: string, teamId: string, botId: string) =>
  join(home, 'locks', `slack-${teamId}-${botId}.lock`)
