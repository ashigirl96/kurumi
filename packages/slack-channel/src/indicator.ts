import type { WorkingIndicator } from '@kurumi/agent-runtime/channel/indicator'
import { Effect } from 'effect'

import { type SlackApiOptions, type Token, callSlack, defaultApiBase } from './deliver.ts'

/** `processing` は止めるボタンが付く表示で、`active` で消える */
export const makeSlackIndicator = (
  options: { botToken: Token } & SlackApiOptions,
): WorkingIndicator => {
  const setStatus =
    (status: 'processing' | 'active') => (target: { room: string; anchor: string }) =>
      Effect.flatMap(options.botToken, (token) =>
        callSlack(options.apiBase ?? defaultApiBase, 'agents.sessions.setStatus', token, {
          channel_id: target.room,
          thread_ts: target.anchor,
          status,
        }),
      )
  return { show: setStatus('processing'), clear: setStatus('active') }
}
