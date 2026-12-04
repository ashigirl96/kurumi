import { existsSync, readFileSync } from 'node:fs'

import {
  type SlackConfig,
  openSlackConfig,
  putSlackConfig,
  removeSlackConfig,
} from '@kurumi/connections/slack-config'
import { createAppUrl } from '@kurumi/slack-channel/channel'

import { parseSecret } from './candidate-input.ts'
import type { Handler } from './cli-types.ts'
import type { CommandSpec } from './command-spec.ts'
import { withStoreRun } from './connection-store.ts'
import { defaultAgent, requireDb } from './home-db.ts'
import { connectionsDbPath } from './paths.ts'
import { configTeam, rotateConfig, SlackApiError } from './slack-api.ts'
import { createSlackApp, updateSlackApps } from './slack-provision.ts'
import { UserError } from './user-error.ts'

const text = { kind: 'text' } as const

export const slackCommands = {
  'slack config set': {
    words: ['slack', 'config', 'set'],
    args: [],
    options: [],
    access: 'write',
  },
  'slack config show': {
    words: ['slack', 'config', 'show'],
    args: [],
    options: [],
    access: 'read',
  },
  'slack config remove': {
    words: ['slack', 'config', 'remove'],
    args: [],
    options: [],
    access: 'write',
  },
  'slack create-app': {
    words: ['slack', 'create-app'],
    args: [],
    options: [
      { name: 'agent', value: text },
      { name: 'name', value: text },
      { name: 'icon', value: text },
    ],
    access: 'write',
  },
  'slack update-app': {
    words: ['slack', 'update-app'],
    args: [],
    options: [{ name: 'agent', value: text }],
    access: 'write',
  },
} as const satisfies Record<string, CommandSpec>

export const readIcon = (path: string | undefined) => {
  if (path === undefined) return undefined
  try {
    return readFileSync(path)
  } catch {
    throw new UserError(`cannot read the icon ${path}`)
  }
}

function refuse(e: unknown): never {
  if (e instanceof SlackApiError) throw new UserError(`Slack refused the token (${e.code})`)
  throw e
}

const prefixed = (value: string, prefix: string, what: string) => {
  if (!value.startsWith(prefix)) throw new UserError(`${what} must start with ${prefix}`)
  return value
}

export const slackHandlers = {
  'slack config set': async ({ ctx: { deps, home } }) => {
    const lines = await deps.readValues([
      'Slack App Configuration Token (xoxe.xoxp-...)',
      'Refresh token (xoxe-..., empty for none)',
    ])
    const accessToken = prefixed(parseSecret(lines.slice(0, 1)), 'xoxe.xoxp-', 'the access token')
    const refresh = (lines[1] ?? '').trim()
    const refreshToken =
      refresh === '' ? null : prefixed(parseSecret([refresh]), 'xoxe-', 'the refresh token')
    const held: SlackConfig = await configTeam(deps.fetch, accessToken).then(
      (teamId) => ({ accessToken, refreshToken, teamId, expiresAt: null }),
      (e: unknown) => {
        if (!(e instanceof SlackApiError && e.code === 'token_expired' && refreshToken !== null))
          refuse(e)
        return rotateConfig(deps.fetch, refreshToken).catch(refuse)
      },
    )
    await withStoreRun(home, deps.places, 'create', (run) => run(putSlackConfig(held)))
    deps.out(`stored the Slack App Configuration Token of workspace ${held.teamId}`)
    deps.out(
      held.refreshToken === null
        ? 'it has no refresh token, so it stops working about 12 hours after Slack issued it'
        : 'this Kurumi Home now owns the refresh token; do not rotate it anywhere else',
    )
  },
  'slack config show': async ({ ctx: { deps, home } }) => {
    const held = existsSync(connectionsDbPath(home.path))
      ? await withStoreRun(home, deps.places, 'open', (run) => run(openSlackConfig))
      : undefined
    if (!held) return deps.out('no Slack App Configuration Token')
    deps.out(`workspace: ${held.teamId}`)
    deps.out(`expires: ${held.expiresAt?.toISOString() ?? 'unknown'}`)
    deps.out(`refresh token: ${held.refreshToken === null ? 'no' : 'yes'}`)
  },
  'slack config remove': async ({ ctx: { deps, home } }) => {
    const removed = await withStoreRun(home, deps.places, 'create', (run) => run(removeSlackConfig))
    deps.out(removed ? 'removed the Slack App Configuration Token' : 'there was none')
  },
  'slack create-app': async ({ options, ctx: { deps, home } }) => {
    const agent = options.agent ?? defaultAgent
    const appName = options.name ?? agent
    const icon = readIcon(options.icon)
    const hasToken =
      existsSync(connectionsDbPath(home.path)) &&
      (await withStoreRun(home, deps.places, 'open', (run) => run(openSlackConfig))) !== undefined
    if (!hasToken) {
      const url = createAppUrl(appName)
      deps.out(url)
      return deps.openUrl(url)
    }
    requireDb(home.path)
    await withStoreRun(home, deps.places, 'create', (run) =>
      createSlackApp({ deps, home, run, agent, appName, icon }, deps.out),
    )
    deps.out(
      'a running Host picks this up within a few seconds; a stopped Host picks it up when it starts',
    )
  },
  'slack update-app': async ({ options, ctx: { deps, home } }) => {
    requireDb(home.path)
    await withStoreRun(home, deps.places, 'create', (run) =>
      updateSlackApps({ deps, run, agent: options.agent }, deps.out),
    )
  },
} satisfies Record<string, Handler>
