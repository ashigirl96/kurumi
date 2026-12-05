import type { JoinInput } from '@kurumi/agent-runtime/access-requests'
import type { AttachmentRef } from '@kurumi/agent-runtime/attachments'
import {
  type EarlierMessage,
  type IndicatorStop,
  type InboundInput,
  type ReceiveOutcome,
  type StopOutcome,
} from '@kurumi/agent-runtime/runtime'
import { Duration, Effect, Option, type Scope } from 'effect'
import { z } from 'zod'

import type { InteractReply, Interaction, Submission } from './approval.ts'
import { toInteraction } from './approval.ts'
import { type CreateAgentOpen, type CreateAgentSubmit, toCreateAgent } from './create-agent.ts'
import { type Token, callSlack, defaultApiBase, readSlack, slackChannelName } from './deliver.ts'

export type SlackLog = {
  readonly event:
    | 'connected'
    | 'disconnected'
    | 'open-failed'
    | 'ignored'
    | 'receive-failed'
    | 'lookup-failed'
    | 'stop-failed'
    | 'interact-failed'
  readonly detail?: string
}

export type SocketModeOptions = {
  readonly appToken: Token
  readonly botToken: Token
  readonly botUserId: string
  /** Instance の利用者。設定は動いている間に変わるので、受信ごとに読む */
  readonly userId: Effect.Effect<string, unknown>
  readonly agent: string
  readonly apiBase?: string
  readonly receive: (input: InboundInput) => Effect.Effect<ReceiveOutcome, unknown>
  /** 自分の bot がチャンネルに加わったとき */
  readonly joined: (join: JoinInput) => Effect.Effect<unknown, unknown>
  readonly stop: (request: IndicatorStop) => Effect.Effect<StopOutcome, unknown>
  /** ボタンの押下と、Agent を作るショートカットの操作。無ければ、操作を受け取っても何もしない。`redeliver` は、残していた受信を、`receive` と同じ道（加わる前の発言の読み込みを含む）にもう一度流す */
  readonly interact?: (
    interaction: Interaction | Submission | CreateAgentOpen | CreateAgentSubmit,
    redeliver: (input: InboundInput) => Effect.Effect<ReceiveOutcome, unknown>,
  ) => Effect.Effect<InteractReply, unknown>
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

export const SlackFile = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  title: z.string().optional(),
  mimetype: z.string().optional(),
  size: z.number().optional(),
  mode: z.string().optional(),
  is_external: z.boolean().optional(),
  is_hidden_by_limit: z.boolean().optional(),
  is_tombstoned: z.boolean().optional(),
})

/** 読めないと分かるものだけ理由を付ける。Slack Connect の制限などは、取り込むときに `files.info` が答える */
const unreadableReason = (file: z.infer<typeof SlackFile>) =>
  file.is_external || file.mode === 'external'
    ? '外部サービスのファイルで、Slack からは取り込めません'
    : file.is_hidden_by_limit || file.mode === 'hidden_by_limit'
      ? 'Slack の無料プランの上限で隠されています'
      : file.is_tombstoned || file.mode === 'tombstone'
        ? '削除されたファイルです'
        : undefined

export const toAttachments = (files: readonly z.infer<typeof SlackFile>[]) =>
  files.map((file): AttachmentRef => {
    const unavailable = unreadableReason(file)
    return {
      name: file.name ?? file.title ?? 'file',
      type: file.mimetype ?? 'application/octet-stream',
      ref: file.id,
      ...(file.size !== undefined && { size: file.size }),
      ...(unavailable !== undefined && { unavailable }),
    }
  })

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
    files: z.array(SlackFile).optional(),
  }),
})

const StopPayload = z.object({
  event: z.object({
    type: z.literal('agent_session_stopped'),
    channel: z.string(),
    user: z.string(),
    thread_ts: z.string(),
  }),
})

const JoinPayload = z.object({
  event: z.object({
    type: z.literal('member_joined_channel'),
    user: z.string(),
    channel: z.string(),
    inviter: z.string().optional(),
  }),
})

/** ほかの人の参加は依頼にしないので、加わったのが自分の bot のときだけ返す */
const toJoin = (
  envelope: Envelope,
  { agent, botUserId }: { readonly agent: string; readonly botUserId: string },
): JoinInput | undefined => {
  const parsed = JoinPayload.safeParse(envelope.payload)
  if (!parsed.success || parsed.data.event.user !== botUserId) return undefined
  const { channel, inviter } = parsed.data.event
  return { channel: slackChannelName, agent, room: channel, ...(inviter && { inviter }) }
}

/** 表示を付けた発言の ts は、イベントの `thread_ts` に戻る */
const toStop = (
  envelope: Envelope,
  { userId, agent }: { readonly userId: string; readonly agent: string },
): IndicatorStop | undefined => {
  const parsed = StopPayload.safeParse(envelope.payload)
  if (!parsed.success) return undefined
  const { channel, user, thread_ts } = parsed.data.event
  return {
    channel: slackChannelName,
    agent,
    room: channel,
    anchor: thread_ts,
    fromUser: user === userId,
  }
}

type Handled =
  | { readonly kind: 'ignore'; readonly reason: string }
  | { readonly kind: 'receive'; readonly input: InboundInput }

const ignore = (reason: string): Handled => ({ kind: 'ignore', reason })

const sentenceSubtypes = new Set(['file_share', 'thread_broadcast'])

export const unescapeEntities = (text: string) =>
  text.replace(/&(lt|gt|amp);/g, (_, name: string) => ({ lt: '<', gt: '>', amp: '&' })[name] ?? '')

export const UserInfo = z.object({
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
      files: z.array(SlackFile).optional(),
    }),
  ),
})

// shortcut: 最初の 1 ページ（200 件）だけを読む。それより長い経緯を踏まえて加わる使い方が出たら、cursor で続きを読む。
const earlierPageSize = '200'

/** 捨てるかの判断と名前の引き直しは後でするので、ここでは変換だけをする */
const toInbound = (
  envelope: Envelope,
  {
    userId,
    agent,
    botUserId,
  }: { readonly userId: string; readonly agent: string; readonly botUserId: string },
  now = new Date(),
): Handled => {
  const parsed = MessagePayload.safeParse(envelope.payload)
  if (!parsed.success || parsed.data.event.type !== 'message') return ignore('unsupported event')
  const { subtype, bot_id, user, text, channel, channel_type, ts, thread_ts, files } =
    parsed.data.event
  if (subtype !== undefined && !sentenceSubtypes.has(subtype)) return ignore('subtype')
  // 自分がアップロードしたファイルのメッセージは `bot_id` を持たないので、送り手の id でも捨てる。
  if (bot_id || !user || user === botUserId) return ignore('bot')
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
      ...(files?.length && { attachments: toAttachments(files) }),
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
    Effect.flatMap(options.botToken, (token) =>
      readSlack(apiBase, method, token, params, schema),
    ).pipe(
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
  const earlierIn = (
    input: InboundInput,
    userId: string,
  ): Effect.Effect<readonly EarlierMessage[]> =>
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
        m.user === options.botUserId ||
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
        fromUser: m.user === userId,
        mentioned: m.text.includes(`<@${options.botUserId}>`),
        body: unescapeEntities(m.text),
        receivedAt: new Date(Number(m.ts.split('.')[0]) * 1000),
        ...(m.files?.length && { attachments: toAttachments(m.files) }),
      }))
    })

  // 加わるかは runtime が決めるので、読み込みは、呼ばれたときにだけ走る形で渡す。
  const receiveWithEarlier = (input: InboundInput, userId: string) =>
    options.receive(
      input.threadRoot !== undefined && input.mentioned && input.conversationKind === 'channel'
        ? { ...input, earlierInThread: earlierIn(input, userId) }
        : input,
    )

  // 失敗しても ack するのは、スレッドではどのターンも根を付け先にするので、受け取り直した停止が同じスレッドの後のターンを止めかねないため。
  const handleStop = (stop: IndicatorStop) =>
    Effect.gen(function* () {
      const outcome = yield* options.stop(stop).pipe(Effect.exit)
      if (outcome._tag === 'Failure')
        options.log({ event: 'stop-failed', detail: String(outcome.cause) })
      else if (outcome.value !== 'requested')
        options.log({ event: 'ignored', detail: `stop ${outcome.value}` })
    })

  const handle = (ws: WebSocket, envelope: Envelope) =>
    Effect.gen(function* () {
      const ack = (payload?: unknown) => {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ envelope_id: envelope.envelope_id, payload }))
      }
      const userId = yield* options.userId.pipe(Effect.exit)
      if (userId._tag === 'Failure') {
        options.log({ event: 'receive-failed', detail: String(userId.cause) })
        return
      }
      const known = { ...options, userId: userId.value }
      const stop = toStop(envelope, known)
      if (stop) {
        yield* handleStop(stop)
        ack()
        return
      }
      const join = toJoin(envelope, known)
      if (join) {
        const outcome = yield* options.joined(join).pipe(Effect.exit)
        if (outcome._tag === 'Failure') {
          options.log({ event: 'receive-failed', detail: String(outcome.cause) })
          return
        }
        ack()
        return
      }
      const handled = toInbound(envelope, known)
      if (handled.kind === 'ignore') {
        options.log({ event: 'ignored', detail: handled.reason })
        ack()
        return
      }
      const named = yield* withNames(handled.input)
      const outcome = yield* receiveWithEarlier(named, known.userId).pipe(Effect.exit)
      if (outcome._tag === 'Failure') {
        options.log({ event: 'receive-failed', detail: String(outcome.cause) })
        return
      }
      ack()
    })

  // events_api と違って再送を頼まない操作なので、先に ack してから処理する。確定（view_submission）だけは、答えでモーダルの閉じ方が決まるので、処理の後に ack する。
  const handleInteractive = (ws: WebSocket, envelope: Envelope) =>
    Effect.gen(function* () {
      const ack = (payload?: object) => {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(
            JSON.stringify({ envelope_id: envelope.envelope_id, ...(payload && { payload }) }),
          )
      }
      const interaction = toCreateAgent(envelope.payload) ?? toInteraction(envelope.payload)
      if (!interaction || !options.interact) {
        ack()
        return
      }
      const submitted = 'kind' in interaction && interaction.kind !== 'create-agent-open'
      if (!submitted) ack()
      const redeliver = (input: InboundInput) =>
        Effect.flatMap(options.userId, (userId) => receiveWithEarlier(input, userId))
      const outcome = yield* options.interact(interaction, redeliver).pipe(Effect.exit)
      if (outcome._tag === 'Failure')
        options.log({ event: 'interact-failed', detail: String(outcome.cause) })
      if (submitted)
        ack(
          outcome._tag === 'Success' && outcome.value
            ? { response_action: 'errors', errors: outcome.value.errors }
            : undefined,
        )
    })

  const openUrl = Effect.flatMap(options.appToken, (token) =>
    callSlack(apiBase, 'apps.connections.open', token, {}),
  ).pipe(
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
        } else if (type === 'events_api') Effect.runFork(handle(ws, envelope.data))
        else if (type === 'interactive') Effect.runFork(handleInteractive(ws, envelope.data))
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
