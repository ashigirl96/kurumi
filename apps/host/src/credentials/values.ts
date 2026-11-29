import { callSlack } from '@kurumi/slack-channel/deliver'
import { Effect } from 'effect'
import { z } from 'zod'

import type { CredentialKind } from './ledger.ts'

export class UserError extends Error {}

const SlackValue = z.object({ appToken: z.string(), botToken: z.string() })
export type SlackValue = z.infer<typeof SlackValue>

export const prompts = {
  model: ['Claude Code token (sk-ant-oat...)'],
  github: ['GitHub fine-grained PAT (github_pat_...)'],
  slack: ['Slack app-level token (xapp-...)', 'Slack bot token (xoxb-...)'],
} as const satisfies Record<CredentialKind, readonly string[]>

const prefixes = { model: 'sk-ant-oat', github: 'github_pat_', app: 'xapp-', bot: 'xoxb-' }

const checked = (label: string, value: string, prefix: string) => {
  if (value.trim() === '') throw new UserError(`${label} is empty`)
  if (!value.startsWith(prefix)) throw new UserError(`${label} must start with ${prefix}`)
  return value.trim()
}

/** 値の頭を確かめ、鍵束に入れる文字列にする。 */
export const parseValues = (kind: CredentialKind, values: readonly string[]): string => {
  const [first = '', second = ''] = values
  if (kind === 'slack')
    return JSON.stringify({
      appToken: checked('app-level token', first, prefixes.app),
      botToken: checked('bot token', second, prefixes.bot),
    } satisfies SlackValue)
  return checked('token', first, prefixes[kind])
}

export const slackValue = (stored: string): SlackValue => SlackValue.parse(JSON.parse(stored))

/** bot のトークンは auth.test で、app-level のトークンは apps.connections.open で確かめる。返った URL には繋がない。 */
export const verifySlack = async (apiBase: string, value: SlackValue) => {
  const auth = await Effect.runPromise(callSlack(apiBase, 'auth.test', value.botToken, {}))
  if (!auth.team_id || !auth.bot_id)
    throw new UserError('slack auth.test returned no team_id or bot_id')
  await Effect.runPromise(callSlack(apiBase, 'apps.connections.open', value.appToken, {}))
  return { teamId: auth.team_id, botId: auth.bot_id }
}
