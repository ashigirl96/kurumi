import { MessageUnreadable, type ReadMessageLink } from '@kurumi/agent-runtime/attachments'
import { Effect, Option } from 'effect'
import { z } from 'zod'

import { botNotMember } from './attachment.ts'
import {
  SlackApiError,
  type SlackApiOptions,
  type Token,
  callSlack,
  defaultApiBase,
  readSlack,
} from './deliver.ts'
import { SlackFile, UserInfo, toAttachments, unescapeEntities } from './socket-mode.ts'

const notLink =
  'Slack のメッセージのリンクの形ではありません（https://<workspace>.slack.com/archives/<会話>/p<数字>）'
const missing = 'メッセージが見つかりません（削除されたか、リンクが違います）'

/** パーマリンクの末尾は、ts の小数点を外して p を付けたもの */
const permalinkStamp = /^p(\d{10})(\d{6})$/

type MessageLink = {
  readonly host: string
  readonly room: string
  readonly ts: string
  readonly threadTs?: string
}

const parseMessageLink = (link: string): MessageLink | undefined => {
  const url = URL.parse(link.trim())
  if (url === null || url.protocol !== 'https:' || !url.hostname.endsWith('.slack.com'))
    return undefined
  const [, archives, room, stamp, ...rest] = url.pathname.split('/')
  const digits = permalinkStamp.exec(stamp ?? '')
  if (archives !== 'archives' || !room || !digits || rest.length > 0) return undefined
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
  channel: z.object({ is_im: z.boolean().optional(), is_mpim: z.boolean().optional() }),
})

// 非公開チャンネルでは、参加していない bot に Slack は会話が無いと答える。
const readFailure = (code: string) =>
  code === 'not_in_channel' || code === 'channel_not_found'
    ? botNotMember
    : code === 'thread_not_found'
      ? missing
      : `Slack が ${code} を返しました`

const refuse = (reason: string) => Effect.fail(new MessageUnreadable({ reason }))

/** 読める範囲は、この Agent の bot が参加している会話だけ。呼んだ会話の利用許可や投稿した人では絞らない */
export const makeSlackReadMessageLink = (
  options: { botToken: Token } & SlackApiOptions,
): ReadMessageLink => {
  const apiBase = options.apiBase ?? defaultApiBase
  return (link) =>
    Effect.gen(function* () {
      const target = parseMessageLink(link)
      if (target === undefined) return yield* refuse(notLink)
      const token = yield* options.botToken
      const { url } = yield* callSlack(apiBase, 'auth.test', token, {})
      if (url === undefined || new URL(url).host !== target.host)
        return yield* refuse(
          `ほかの workspace のリンクです。読めるのは ${url} のメッセージだけです`,
        )
      const unreadable = Effect.mapError((error: unknown) =>
        error instanceof SlackApiError
          ? new MessageUnreadable({ reason: readFailure(error.code) })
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
      // 返信の窓には根も入るので、ts が一致する 1 件を選ぶ。
      const window = {
        channel: target.room,
        latest: target.ts,
        oldest: target.ts,
        inclusive: 'true',
      }
      const { messages } = yield* (
        target.threadTs === undefined
          ? readSlack(apiBase, 'conversations.history', token, { ...window, limit: '1' }, Messages)
          : readSlack(
              apiBase,
              'conversations.replies',
              token,
              { ...window, ts: target.threadTs },
              Messages,
            )
      ).pipe(unreadable)
      const message = messages.find((m) => m.ts === target.ts)
      if (message === undefined) return yield* refuse(missing)
      const sender = message.user ?? message.bot_id ?? '不明'
      const name =
        message.user === undefined
          ? Option.none()
          : yield* readSlack(apiBase, 'users.info', token, { user: message.user }, UserInfo).pipe(
              Effect.map(({ user }) => user.profile?.display_name || user.real_name || user.name),
              Effect.option,
            )
      return {
        sender,
        senderName: Option.getOrElse(name, () => sender),
        postedAt: new Date(Number(target.ts.split('.')[0]) * 1000),
        body: unescapeEntities(message.text ?? ''),
        ...(message.files?.length && { attachments: toAttachments(message.files) }),
      }
    }).pipe(Effect.timeout('30 seconds'))
}
