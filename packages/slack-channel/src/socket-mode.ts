import type { InboundInput, ReceiveOutcome } from '@kurumi/agent-runtime/runtime'
import { Duration, Effect, type Scope } from 'effect'
import { z } from 'zod'

import { callSlack, defaultApiBase, slackChannelName } from './deliver.ts'

export type SlackLog = {
  readonly event: 'connected' | 'disconnected' | 'open-failed' | 'ignored' | 'receive-failed'
  readonly detail?: string
}

export type SocketModeOptions = {
  readonly appToken: string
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
    ts: z.string().optional(),
  }),
})

const SlashPayload = z.object({
  command: z.string(),
  text: z.string().optional(),
  user_id: z.string(),
  channel_id: z.string(),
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

/** 送り主の確認と変換だけをする。ack と receive は呼ばない。 */
export const toInbound = (
  envelope: Envelope,
  { userId, agent }: Pick<SocketModeOptions, 'userId' | 'agent'>,
  now = new Date(),
): Handled => {
  if (envelope.type === 'slash_commands') {
    const slash = SlashPayload.safeParse(envelope.payload)
    const command = slash.data?.text?.trim() ?? ''
    // コマンドは Agent ごとの `/<agent>` で、`stop` と `new` を受ける。
    if (!slash.success || slash.data.command !== `/${agent}` || !commands.has(command))
      return ignore('unsupported command')
    if (slash.data.user_id !== userId) return ignore('sender')
    return {
      kind: 'receive',
      input: {
        channel: slackChannelName,
        conversation: slash.data.channel_id,
        agent,
        platformMessageId: slash.data.trigger_id,
        sender: slash.data.user_id,
        body: `/${command}`,
        receivedAt: now,
      },
    }
  }
  const parsed = MessagePayload.safeParse(envelope.payload)
  if (!parsed.success || parsed.data.event.type !== 'message') return ignore('unsupported event')
  const { subtype, bot_id, user, text, channel, ts } = parsed.data.event
  if (subtype !== undefined && !sentenceSubtypes.has(subtype)) return ignore('subtype')
  if (bot_id) return ignore('bot')
  if (user !== userId) return ignore('sender')
  if (text === undefined || !channel || !ts) return ignore('no text')
  return {
    kind: 'receive',
    input: {
      channel: slackChannelName,
      conversation: channel,
      agent,
      platformMessageId: ts,
      sender: user,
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
      const outcome = yield* options.receive(handled.input).pipe(Effect.exit)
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
