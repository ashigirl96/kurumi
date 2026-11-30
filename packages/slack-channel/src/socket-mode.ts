import type { InboundInput, ReceiveOutcome } from '@kurumi/agent-runtime/runtime'
import { Duration, Effect, type Scope } from 'effect'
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
  /** 送り手と会話の名前を引く */
  readonly botToken: string
  /** この app の bot の user id。本文にこれへのメンションがあれば `mentioned` */
  readonly botUserId: string
  readonly userId: string
  /** この app が属する Agent。受信はこの Agent の受信になる */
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

const commands = new Set(['stop', 'new'])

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

/** 変換だけをする。利用者かどうか、メンションの有無で捨てるのは Runtime。名前は id のままにする。 */
export const toInbound = (
  envelope: Envelope,
  { userId, agent, botUserId }: Pick<SocketModeOptions, 'userId' | 'agent' | 'botUserId'>,
  now = new Date(),
): Handled => {
  if (envelope.type === 'slash_commands') {
    const slash = SlashPayload.safeParse(envelope.payload)
    const command = slash.data?.text?.trim() ?? ''
    // コマンドは Agent ごとの `/<agent>` で、`stop` と `new` を受ける。
    if (!slash.success || slash.data.command !== `/${agent}` || !commands.has(command))
      return ignore('unsupported command')
    const { user_id, user_name, channel_id, channel_name } = slash.data
    return {
      kind: 'receive',
      input: {
        channel: slackChannelName,
        conversation: channel_id,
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
  const { subtype, bot_id, user, text, channel, channel_type, ts } = parsed.data.event
  if (subtype !== undefined && !sentenceSubtypes.has(subtype)) return ignore('subtype')
  if (bot_id || !user) return ignore('bot')
  if (text === undefined || !channel || !ts) return ignore('no text')
  return {
    kind: 'receive',
    input: {
      channel: slackChannelName,
      conversation: channel,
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

  // 動かない受信（メンションの無いチャンネルの受信）では、名前を引かない。
  const withNames = (input: InboundInput) =>
    Effect.gen(function* () {
      if (input.conversationKind === 'channel' && !input.mentioned) return input
      const [user, conversation] = yield* Effect.all(
        [
          lookup('users.info', { user: input.sender }, UserInfo),
          input.conversationKind === 'dm'
            ? Effect.succeedNone
            : lookup('conversations.info', { channel: input.conversation }, ConversationInfo),
        ],
        { concurrency: 'unbounded' },
      )
      const profile = user._tag === 'Some' ? user.value.user : undefined
      const senderName =
        profile?.profile?.display_name || profile?.real_name || profile?.name || input.sender
      return {
        ...input,
        senderName,
        conversationName:
          input.conversationKind === 'dm'
            ? senderName
            : conversation._tag === 'Some'
              ? conversation.value.channel.name
              : input.conversation,
      }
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
      const input =
        envelope.type === 'slash_commands' ? handled.input : yield* withNames(handled.input)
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
