import {
  type LinkedMessage,
  MessageUnreadable,
  type ReadMessageLink,
  type ReadScope,
} from '@kurumi/agent-runtime/channel/message-link'
import { Effect } from 'effect'
import { z } from 'zod'

import { failureReason, messageMissing } from './attachment.ts'
import {
  SlackApiError,
  type SlackApiOptions,
  type Token,
  callSlack,
  defaultApiBase,
  readSlack,
} from './deliver.ts'
import { SlackFile, UserInfo, toAttachments, unescapeEntities } from './slack-message.ts'

const notLink =
  'Slack のメッセージのリンクの形ではありません（https://<workspace>.slack.com/archives/<会話>/p<数字>）'

/** パーマリンクの末尾は、ts の小数点を外して p を付けたもの */
const permalinkStamp = /^p(\d{10})(\d{6})$/

const channelMention = /^<#([CGD][A-Z0-9]+)(?:\|[^>]*)?>$/
const roomId = /^[CGD][A-Z0-9]+$/

type LinkTarget = {
  readonly host?: string
  readonly room: string
  readonly ts?: string
  readonly threadTs?: string
}

const parseLink = (link: string): LinkTarget | undefined => {
  const mention = channelMention.exec(link.trim())
  if (mention) return { room: mention[1]! }
  const url = URL.parse(link.trim())
  if (url === null || url.protocol !== 'https:' || !url.hostname.endsWith('.slack.com'))
    return undefined
  const [, archives, room, stamp, ...rest] = url.pathname.split('/')
  if (archives !== 'archives' || !room || !roomId.test(room) || rest.length > 0) return undefined
  if (stamp === undefined || stamp === '') return { host: url.host, room }
  const digits = permalinkStamp.exec(stamp)
  if (!digits) return undefined
  const ts = `${digits[1]}.${digits[2]}`
  const threadTs = url.searchParams.get('thread_ts')
  return { host: url.host, room, ts, ...(threadTs && threadTs !== ts && { threadTs }) }
}

const Messages = z.object({
  messages: z.array(
    z.object({
      ts: z.string(),
      user: z.string().optional(),
      bot_id: z.string().optional(),
      text: z.string().optional(),
      files: z.array(SlackFile).optional(),
    }),
  ),
})

const Conversation = z.object({
  channel: z.object({
    is_im: z.boolean().optional(),
    is_mpim: z.boolean().optional(),
    is_private: z.boolean().optional(),
  }),
})

const refuse = (reason: string) => Effect.fail(new MessageUnreadable({ reason }))

// 公開だと Slack が明言したときだけ通す。答えに is_private が無ければ、非公開として断る。
const isOutside = (scope: ReadScope, room: string, channel: { is_private?: boolean }) =>
  scope.kind === 'own-or-public' && scope.room !== room && channel.is_private !== false

/** 読める範囲は、この Agent の bot が参加している会話だけ */
export const makeSlackReadMessageLink = (
  options: { botToken: Token } & SlackApiOptions,
): ReadMessageLink => {
  const apiBase = options.apiBase ?? defaultApiBase
  return ({ link, read, limit, scope }) =>
    Effect.gen(function* () {
      const target = parseLink(link)
      if (target === undefined) return yield* refuse(notLink)
      if (target.ts === undefined && read !== 'channel')
        return yield* refuse(`${read} の読み取りには、メッセージのリンクが要ります`)
      const token = yield* options.botToken
      const { url } = yield* callSlack(apiBase, 'auth.test', token, {})
      if (url === undefined || (target.host !== undefined && new URL(url).host !== target.host))
        return yield* refuse(
          `ほかの workspace のリンクです。読めるのは ${url} のメッセージだけです`,
        )
      const unreadable = Effect.mapError((error: unknown) =>
        error instanceof SlackApiError
          ? new MessageUnreadable({ reason: failureReason(error.code) })
          : error,
      )
      // 3 人以上の DM の id は C や G で始まるので、id の頭では見分けられない。
      const { channel } = yield* readSlack(
        apiBase,
        'conversations.info',
        token,
        { channel: target.room },
        Conversation,
      ).pipe(unreadable)
      if (channel.is_im || channel.is_mpim)
        return yield* refuse('DM のメッセージは、リンクから読めません')
      if (isOutside(scope, target.room, channel))
        return yield* refuse(
          `この会話の利用許可が「全員」なので、非公開チャンネル（${target.room}）は読めません。bot との DM からなら読めます`,
        )
      const call = (method: string, params: Record<string, string>) =>
        readSlack(apiBase, method, token, { channel: target.room, ...params }, Messages).pipe(
          unreadable,
          Effect.map(({ messages }) => messages),
        )
      const linkOf = (ts: string, threadTs?: string) =>
        `${new URL(url).origin}/archives/${target.room}/p${ts.replace('.', '')}` +
        (threadTs !== undefined && threadTs !== ts ? `?thread_ts=${threadTs}` : '')
      const found =
        read === 'channel'
          ? (yield* call('conversations.history', {
              limit: String(limit),
              ...(target.ts !== undefined && { latest: target.ts, inclusive: 'true' }),
            })).toReversed()
          : read === 'thread'
            ? yield* call('conversations.replies', {
                ts: target.threadTs ?? target.ts!,
                limit: String(limit),
              })
            : (yield* target.threadTs === undefined
                ? call('conversations.history', {
                    latest: target.ts!,
                    oldest: target.ts!,
                    inclusive: 'true',
                    limit: '1',
                  })
                : call('conversations.replies', {
                    ts: target.threadTs,
                    latest: target.ts!,
                    oldest: target.ts!,
                    inclusive: 'true',
                  })).filter((m) => m.ts === target.ts)
      if (found.length === 0 && read !== 'channel') return yield* refuse(messageMissing)
      const threadRoot =
        read === 'channel'
          ? undefined
          : (target.threadTs ?? (read === 'thread' ? target.ts : undefined))
      const names = new Map<string, string>()
      const nameOf = (user: string) =>
        names.has(user)
          ? Effect.succeed(names.get(user)!)
          : readSlack(apiBase, 'users.info', token, { user }, UserInfo).pipe(
              Effect.map(({ user: u }) => u.profile?.display_name || u.real_name || u.name),
              Effect.orElseSucceed(() => user),
              Effect.tap((name) => Effect.sync(() => names.set(user, name))),
            )
      return yield* Effect.forEach(found, (message) =>
        Effect.gen(function* () {
          const sender = message.user ?? message.bot_id ?? '不明'
          return {
            sender,
            senderName: message.user === undefined ? sender : yield* nameOf(message.user),
            postedAt: new Date(Number(message.ts.split('.')[0]) * 1000),
            body: unescapeEntities(message.text ?? ''),
            ...(message.files?.length && { attachments: toAttachments(message.files) }),
            link: linkOf(message.ts, threadRoot),
          } satisfies LinkedMessage
        }),
      )
    }).pipe(Effect.timeout('30 seconds'))
}
