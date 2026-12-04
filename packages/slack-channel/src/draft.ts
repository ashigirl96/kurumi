import type { DraftPad } from '@kurumi/agent-runtime/runtime'
import { Effect } from 'effect'

import { type SlackApiOptions, type Token, callSlack, defaultApiBase } from './deliver.ts'
import { renderOutbound } from './format.ts'

// 最後の文と同じ整形の最初の部分を出すので、final に置き換わるときに文面が跳ばない。
const rendered = (body: string) => renderOutbound({ kind: 'final', body })[0] ?? ''

export const makeSlackDraftPad = (options: { botToken: Token } & SlackApiOptions): DraftPad => {
  const call = (method: string, body: Record<string, unknown>) =>
    Effect.flatMap(options.botToken, (token) =>
      callSlack(options.apiBase ?? defaultApiBase, method, token, body),
    )
  return {
    post: (target, text) =>
      call('chat.postMessage', {
        channel: target.room,
        ...(target.threadRoot !== undefined && { thread_ts: target.threadRoot }),
        text: rendered(text),
        unfurl_links: false,
        unfurl_media: false,
      }).pipe(
        Effect.flatMap(({ ts }) =>
          ts === undefined
            ? Effect.fail(new Error('slack chat.postMessage: no ts'))
            : Effect.succeed(ts),
        ),
      ),
    edit: (target, id, text) =>
      call('chat.update', { channel: target.room, ts: id, text: rendered(text) }).pipe(
        Effect.asVoid,
      ),
    remove: (target, id) =>
      call('chat.delete', { channel: target.room, ts: id }).pipe(Effect.asVoid),
  }
}
