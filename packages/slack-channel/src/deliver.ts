import type { Deliver } from '@kurumi/agent-runtime/runtime'
import { Effect } from 'effect'
import { z } from 'zod'

import { renderOutbound } from './format.ts'

export const slackChannelName = 'slack'
export const defaultApiBase = 'https://slack.com/api'

const SlackResponse = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  url: z.string().optional(),
})

export type SlackApiOptions = { readonly apiBase?: string }

export const callSlack = (
  apiBase: string,
  method: string,
  token: string,
  body: Record<string, unknown>,
): Effect.Effect<z.infer<typeof SlackResponse>, Error> =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(`${apiBase}/${method}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(body),
      })
      const json = SlackResponse.parse(await response.json())
      if (!response.ok || !json.ok)
        throw new Error(`slack ${method}: ${json.error ?? response.status}`)
      return json
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

export const makeSlackDeliver =
  (options: { botToken: string } & SlackApiOptions): Deliver =>
  (message) =>
    Effect.forEach(
      renderOutbound(message),
      (text) =>
        callSlack(options.apiBase ?? defaultApiBase, 'chat.postMessage', options.botToken, {
          channel: message.conversation,
          text,
          unfurl_links: false,
          unfurl_media: false,
        }),
      { discard: true },
    )
