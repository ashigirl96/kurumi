import type { WorkingIndicator } from '@kurumi/agent-runtime/runtime'

import { type SlackApiOptions, callSlack, defaultApiBase } from './deliver.ts'

/** `processing` は止めるボタンが付く表示で、`active` で消える */
export const makeSlackIndicator = (
  options: { botToken: string } & SlackApiOptions,
): WorkingIndicator => {
  const setStatus =
    (status: 'processing' | 'active') => (target: { room: string; anchor: string }) =>
      callSlack(options.apiBase ?? defaultApiBase, 'agents.sessions.setStatus', options.botToken, {
        channel_id: target.room,
        thread_ts: target.anchor,
        status,
      })
  return { show: setStatus('processing'), clear: setStatus('active') }
}
