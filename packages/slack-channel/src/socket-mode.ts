import {
  type EarlierMessage,
  type InboundInput,
  type ReceiveOutcome,
  commandNames,
} from '@kurumi/agent-runtime/runtime'
import { Duration, Effect, Option, type Scope } from 'effect'
import { z } from 'zod'

import { callSlack, defaultApiBase, readSlack, slackChannelName } from './deliver.ts'

export type SlackLog = {
  readonly event:
    | 'connected'
    | 'disconnected'
    | 'open-failed'
    | 'ignored'
    | 'receive-failed'
    | 'lookup-failed'
  readonly detail?: string
}

export type SocketModeOptions = {
  readonly appToken: string
  readonly botToken: string
  readonly botUserId: string
  readonly userId: string
  readonly agent: string
  readonly apiBase?: string
  readonly receive: (input: InboundInput) => Effect.Effect<ReceiveOutcome, unknown>
  readonly log: (entry: SlackLog) => void
  readonly reconnectDelay?: Duration.Input
  readonly pingInterval?: Duration.Input
  readonly pongTimeout?: Duration.Input
}

const Envelope = z.object({
  type: z.string(),
  envelope_id: z.string().optional(),
  payload: z.unknown().optional(),
})
type Envelope = z.infer<typeof Envelope>

const MessagePayload = z.object({
  event: z.object({
    type: z.string(),
    subtype: z.string().optional(),
    bot_id: z.string().optional(),
    user: z.string().optional(),
    text: z.string().optional(),
    channel: z.string().optional(),
    channel_type: z.string().optional(),
    ts: z.string().optional(),
    thread_ts: z.string().optional(),
  }),
})

const SlashPayload = z.object({
  command: z.string(),
  text: z.string().optional(),
  user_id: z.string(),
  user_name: z.string().optional(),
  channel_id: z.string(),
  channel_name: z.string().optional(),
  trigger_id: z.string(),
})

type Handled =
  | { readonly kind: 'ignore'; readonly reason: string }
  | { readonly kind: 'receive'; readonly input: InboundInput }

const ignore = (reason: string): Handled => ({ kind: 'ignore', reason })

const sentenceSubtypes = new Set(['file_share', 'thread_broadcast'])

const outcomeReplies: Partial<Record<ReceiveOutcome, string>> = {
  stop: '停止を受け付けました。',
  'new-session': '新しい会話を始めます。',
}

const unescapeEntities = (text: string) =>
  text.replace(/&(lt|gt|amp);/g, (_, name: string) => ({ lt: '<', gt: '>', amp: '&' })[name] ?? '')

const UserInfo = z.object({
  user: z.object({
    name: z.string(),
    real_name: z.string().optional(),
    profile: z.object({ display_name: z.string().optional() }).optional(),
  }),
})
const ConversationInfo = z.object({ channel: z.object({ name: z.string() }) })
const Replies = z.object({
  messages: z.array(
    z.object({
      subtype: z.string().optional(),
      bot_id: z.string().optional(),
      user: z.string().optional(),
      text: z.string().optional(),
      ts: z.string(),
    }),
  ),
})

// shortcut: 最初の 1 ページ（200 件）だけを読む。それより長い経緯を踏まえて加わる使い方が出たら、cursor で続きを読む。
const earlierPageSize = '200'

/** 捨てるかの判断と名前の引き直しは後でするので、ここでは変換だけをする */
export const toInbound = (
  envelope: Envelope,
  { userId, agent, botUserId }: Pick<SocketModeOptions, 'userId' | 'agent' | 'botUserId'>,
  now = new Date(),
): Handled => {
  if (envelope.type === 'slash_commands') {
    const slash = SlashPayload.safeParse(envelope.payload)
    const command = slash.data?.text?.trim() ?? ''
    if (
      !slash.success ||
      slash.data.command !== `/${agent}` ||
      !commandNames.some((name) => name === command)
    )
      return ignore('unsupported command')
    const { user_id, user_name, channel_id, channel_name } = slash.data
    return {
      kind: 'receive',
      input: {
        channel: slackChannelName,
        room: channel_id,
        agent,
        platformMessageId: slash.data.trigger_id,
        sender: user_id,
        senderName: user_name ?? user_id,
        fromUser: user_id === userId,
        conversationKind: channel_name === 'directmessage' ? 'dm' : 'channel',
        conversationName: channel_name ?? channel_id,
        // Agent の名前のコマンドは、その Agent への呼びかけ。
        mentioned: true,
        body: `/${command}`,
        receivedAt: now,
      },
    }
  }
  const parsed = MessagePayload.safeParse(envelope.payload)
  if (!parsed.success || parsed.data.event.type !== 'message') return ignore('unsupported event')
  const { subtype, bot_id, user, text, channel, channel_type, ts, thread_ts } = parsed.data.event
  if (subtype !== undefined && !sentenceSubtypes.has(subtype)) return ignore('subtype')
  if (bot_id || !user) return ignore('bot')
  if (text === undefined || !channel || !ts) return ignore('no text')
  return {
    kind: 'receive',
    input: {
      channel: slackChannelName,
      room: channel,
      // スレッドの根の発言には `ts` と同じ `thread_ts` が付く。`thread_broadcast` には `parent_user_id` が無いので、それは見ない。
      ...(thread_ts && thread_ts !== ts && { threadRoot: thread_ts }),
      agent,
      platformMessageId: ts,
      sender: user,
      senderName: user,
      fromUser: user === userId,
      conversationKind: channel_type === 'im' ? 'dm' : 'channel',
      conversationName: channel,
      mentioned: text.includes(`<@${botUserId}>`),
      body: unescapeEntities(text),
      receivedAt: now,
    },
  }
}

export const connectSocketMode = (
  options: SocketModeOptions,
): Effect.Effect<void, never, Scope.Scope> => {
  const apiBase = options.apiBase ?? defaultApiBase
  const delay = options.reconnectDelay ?? '5 seconds'
  const pingMillis = Duration.toMillis(options.pingInterval ?? '30 seconds')
  const pongMillis = Duration.toMillis(options.pongTimeout ?? '10 seconds')

  // 引けなかった名前は id のままにし、受信を止めない。
  const lookup = <T>(method: string, params: Record<string, string>, schema: z.ZodType<T>) =>
    readSlack(apiBase, method, options.botToken, params, schema).pipe(
      Effect.timeout('5 seconds'),
      Effect.tapError((error) =>
        Effect.sync(() => options.log({ event: 'lookup-failed', detail: `${method}: ${error}` })),
      ),
      Effect.option,
    )

  // 名前は Instance の中で覚える。引けなかった名前は覚えず、次の受信でもう一度引く。
  const names = new Map<string, string>()
  const remembered = (key: string, find: Effect.Effect<Option.Option<string>>) =>
    Effect.gen(function* () {
      const known = names.get(key)
      if (known !== undefined) return Option.some(known)
      const found = yield* find
      if (Option.isSome(found)) names.set(key, found.value)
      return found
    })

  const userName = (id: string) =>
    remembered(
      `user:${id}`,
      lookup('users.info', { user: id }, UserInfo).pipe(
        Effect.map(
          Option.map(({ user }) => user.profile?.display_name || user.real_name || user.name),
        ),
      ),
    )
  const roomName = (id: string) =>
    remembered(
      `room:${id}`,
      lookup('conversations.info', { channel: id }, ConversationInfo).pipe(
        Effect.map(Option.map(({ channel }) => channel.name)),
      ),
    )

  const withNames = (input: InboundInput) =>
    Effect.gen(function* () {
      const [user, room] = yield* Effect.all(
        [
          userName(input.sender),
          input.conversationKind === 'dm' ? Effect.succeedNone : roomName(input.room),
        ],
        { concurrency: 'unbounded' },
      )
      const senderName = Option.getOrElse(user, () => input.sender)
      return {
        ...input,
        senderName,
        conversationName:
          input.conversationKind === 'dm' ? senderName : Option.getOrElse(room, () => input.room),
      }
    })

  /** 読めなかったときは、加わる前の発言なしで答える。加わる受信は止めない */
  const earlierIn = (input: InboundInput): Effect.Effect<readonly EarlierMessage[]> =>
    Effect.gen(function* () {
      const replies = yield* lookup(
        'conversations.replies',
        { channel: input.room, ts: input.threadRoot ?? '', limit: earlierPageSize },
        Replies,
      )
      if (replies._tag === 'None') return []
      const { messages } = replies.value
      const at = messages.findIndex((m) => m.ts === input.platformMessageId)
      const people = (at === -1 ? messages : messages.slice(0, at)).flatMap((m) =>
        // bot の発言は、受信と同じく捨てる。会話の人数にも数えない。
        m.user === undefined ||
        m.bot_id ||
        m.text === undefined ||
        (m.subtype !== undefined && !sentenceSubtypes.has(m.subtype))
          ? []
          : [{ ...m, user: m.user, text: m.text }],
      )
      // 同じ人は 1 度だけ引く。覚えるのは引けた後なので、重ねて引くと人数でなく発言の数だけ呼ぶ。
      const senders = [...new Set(people.map((m) => m.user))]
      const nameOf = new Map(
        yield* Effect.forEach(
          senders,
          (id) => Effect.map(userName(id), (name) => [id, name] as const),
          {
            concurrency: 'unbounded',
          },
        ),
      )
      return people.map((m): EarlierMessage => ({
        platformMessageId: m.ts,
        sender: m.user,
        senderName: Option.getOrElse(nameOf.get(m.user)!, () => m.user),
        fromUser: m.user === options.userId,
        mentioned: m.text.includes(`<@${options.botUserId}>`),
        body: unescapeEntities(m.text),
        receivedAt: new Date(Number(m.ts.split('.')[0]) * 1000),
      }))
    })

  const handle = (ws: WebSocket, envelope: Envelope) =>
    Effect.gen(function* () {
      const ack = (payload?: unknown) => {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ envelope_id: envelope.envelope_id, payload }))
      }
      const handled = toInbound(envelope, options)
      if (handled.kind === 'ignore') {
        options.log({ event: 'ignored', detail: handled.reason })
        ack()
        return
      }
      const named =
        envelope.type === 'slash_commands' ? handled.input : yield* withNames(handled.input)
      // 加わるかは runtime が決めるので、読み込みは、呼ばれたときにだけ走る形で渡す。
      const input =
        named.threadRoot !== undefined && named.mentioned && named.conversationKind === 'channel'
          ? { ...named, earlierInThread: earlierIn(named) }
          : named
      const outcome = yield* options.receive(input).pipe(Effect.exit)
      if (outcome._tag === 'Failure') {
        options.log({ event: 'receive-failed', detail: String(outcome.cause) })
        return
      }
      const text = outcomeReplies[outcome.value]
      ack(
        envelope.type === 'slash_commands' && text
          ? { response_type: 'ephemeral', text }
          : undefined,
      )
    })

  const openUrl = callSlack(apiBase, 'apps.connections.open', options.appToken, {}).pipe(
    Effect.map((json) => json.url ?? ''),
    Effect.timeout('10 seconds'),
  )

  const session = (url: string) =>
    Effect.callback<'disconnect' | 'closed'>((resume) => {
      const ws = new WebSocket(url)
      let reason: 'disconnect' | 'closed' = 'closed'
      ws.addEventListener('message', (event) => {
        const frame = Effect.try(() => JSON.parse(String(event.data))).pipe(
          Effect.option,
          Effect.runSync,
        )
        if (frame._tag === 'None') return
        const envelope = Envelope.safeParse(frame.value)
        if (!envelope.success) return
        const { type } = envelope.data
        if (type === 'hello') options.log({ event: 'connected' })
        else if (type === 'disconnect') {
          reason = 'disconnect'
          ws.close()
        } else if (type === 'events_api' || type === 'slash_commands')
          Effect.runFork(handle(ws, envelope.data))
      })
      ws.addEventListener('close', () => resume(Effect.succeed(reason)))
      ws.addEventListener('error', () => ws.close())
      let pongDeadline: ReturnType<typeof setTimeout> | undefined
      ws.addEventListener('pong', () => clearTimeout(pongDeadline))
      const pinger = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return
        ws.ping()
        clearTimeout(pongDeadline)
        pongDeadline = setTimeout(() => {
          clearInterval(pinger)
          // pong を返さない相手は close の返事も返さず、close() では接続が残る
          ws.terminate()
          resume(Effect.succeed('closed'))
        }, pongMillis)
      }, pingMillis)
      return Effect.sync(() => {
        clearInterval(pinger)
        clearTimeout(pongDeadline)
        ws.close()
      })
    })

  const loop = Effect.gen(function* () {
    const url = yield* openUrl.pipe(Effect.option)
    if (url._tag === 'None') {
      options.log({ event: 'open-failed' })
      yield* Effect.sleep(delay)
      return
    }
    const reason = yield* session(url.value)
    options.log({ event: 'disconnected', detail: reason })
    if (reason === 'closed') yield* Effect.sleep(delay)
  }).pipe(Effect.forever)

  return Effect.forkScoped(loop).pipe(Effect.asVoid)
}
