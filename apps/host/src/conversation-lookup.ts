import { placeOf } from '@kurumi/agent-runtime/conversation-place'
import { findThread } from '@kurumi/agent-runtime/store'
import { defaultAgent, readSettings, withDb } from '@kurumi/home/db'
import { UserError } from '@kurumi/home/user-error'
import { slackChannelName } from '@kurumi/slack-channel/deliver'

export const existingAgent = async (home: string, name: string | undefined) => {
  const agent = name ?? defaultAgent
  if (!(await readSettings(home)).agents.some((a) => a.name === agent))
    throw new UserError(`no agent named ${agent}`)
  return agent
}

export const describeConversation = (options: { conversation?: string; thread?: string }) =>
  options.thread === undefined
    ? `conversation ${options.conversation}`
    : `thread ${options.thread} of conversation ${options.conversation}`

export const findConversation = async (
  home: string,
  options: { agent?: string; conversation?: string; thread?: string },
) => {
  const agent = await existingAgent(home, options.agent)
  const conversation = await withDb(
    home,
    findThread(
      { channel: slackChannelName, agent, room: options.conversation ?? '' },
      placeOf(options.thread ?? ''),
    ),
  )
  if (!conversation) throw new UserError(`no ${describeConversation(options)} of agent ${agent}`)
  return { agent, conversation }
}
