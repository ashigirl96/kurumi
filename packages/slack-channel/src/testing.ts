import type { ServerWebSocket } from 'bun'
import { z } from 'zod'

const Post = z.object({
  channel: z.string(),
  thread_ts: z.string().optional(),
  text: z.string(),
  blocks: z.array(z.looseObject({ type: z.string() })).optional(),
  unfurl_links: z.boolean(),
  unfurl_media: z.boolean(),
})
const Ephemeral = z.object({
  channel: z.string(),
  thread_ts: z.string().optional(),
  user: z.string(),
  text: z.string(),
})
const Update = z.object({
  channel: z.string(),
  ts: z.string(),
  text: z.string(),
  blocks: z.array(z.looseObject({ type: z.string() })).optional(),
})
const Delete = z.object({ channel: z.string(), ts: z.string() })
const ViewOpen = z.object({ trigger_id: z.string(), view: z.looseObject({ type: z.string() }) })
const SessionStatus = z.object({
  channel_id: z.string(),
  thread_ts: z.string(),
  status: z.string(),
})
const Ack = z.object({
  envelope_id: z.string(),
  payload: z.looseObject({}).optional(),
})

type ThreadMessage = {
  readonly ts: string
  readonly user?: string
  readonly text?: string
  readonly bot_id?: string
  readonly subtype?: string
}

export type FakeSlack = {
  readonly apiBase: string
  readonly posts: (z.infer<typeof Post> & { readonly token: string; readonly ts: string })[]
  readonly acks: z.infer<typeof Ack>[]
  /** `chat.update` の呼び出し */
  readonly updates: (z.infer<typeof Update> & { readonly token: string })[]
  /** `chat.delete` の呼び出し */
  readonly deletes: (z.infer<typeof Delete> & { readonly token: string })[]
  /** 入れた値で `chat.update` を断る（`message_not_found` など）。`undefined` なら受ける */
  readonly updateError: { value: string | undefined }
  /** `views.open` の呼び出し（履歴には投稿されない） */
  readonly views: (z.infer<typeof ViewOpen> & { readonly token: string })[]
  readonly ephemerals: (z.infer<typeof Ephemeral> & { readonly token: string })[]
  readonly statuses: (z.infer<typeof SessionStatus> & { readonly token: string })[]
  readonly failStatus: { value: boolean }
  readonly users: Map<string, string>
  readonly conversations: Map<string, string>
  /** スレッドの発言（根を含む）。キーは `<チャンネルの id>:<根の ts>`。無いスレッドは thread_not_found */
  readonly threads: Map<string, ThreadMessage[]>
  /** 読むメソッドの呼び出しの記録。`users.info U1` のように、メソッドと対象を並べる */
  readonly lookups: string[]
  readonly failPostAttempts: Set<number>
  readonly notInChannel: Set<string>
  readonly identity: { teamId: string; botId: string; botUserId: string }
  readonly connections: () => number
  /** 開いたまま、まだ閉じていない接続の数 */
  readonly openConnections: () => number
  readonly sendStop: (
    stop: { envelopeId: string; channel: string; user: string; threadTs: string },
    appToken?: string,
  ) => void
  /** ボタンの押下（Socket Mode の `interactive` の封筒） */
  readonly sendAction: (
    action: {
      user: string
      actionId: string
      value: string
      channel: string
      messageTs: string
      triggerId?: string
    },
    appToken?: string,
  ) => void
  /** モーダルの確定（`view_submission`）。`view` は、`views.open` で受けたモーダル */
  readonly sendSubmit: (
    submit: {
      user: string
      view: Record<string, unknown>
      selected: string
    },
    appToken?: string,
  ) => void
  readonly send: (message: Record<string, unknown>, appToken?: string) => void
  readonly sendRaw: (frame: string) => void
  readonly stop: () => void
}

const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// Bun の WebSocket サーバーは ping に必ず pong を返すので、返さない相手は生の TCP で作る。
const startDeafSocket = (onOpen: () => void, onClose: () => void) =>
  Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket, data) {
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(Buffer.from(data).toString())?.[1]
        if (!key) return
        const accept = new Bun.CryptoHasher('sha1').update(key + wsGuid).digest('base64')
        const hello = JSON.stringify({ type: 'hello' })
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        )
        socket.write(Buffer.concat([Buffer.from([0x81, hello.length]), Buffer.from(hello)]))
        onOpen()
      },
      close: onClose,
    },
  })

export const fakeSlack = (options: { deaf?: boolean } = {}): FakeSlack => {
  const posts: FakeSlack['posts'] = []
  const acks: FakeSlack['acks'] = []
  const updates: FakeSlack['updates'] = []
  const deletes: FakeSlack['deletes'] = []
  const updateError: FakeSlack['updateError'] = { value: undefined }
  const views: FakeSlack['views'] = []
  let actions = 0
  const ephemerals: FakeSlack['ephemerals'] = []
  const statuses: FakeSlack['statuses'] = []
  const failStatus = { value: false }
  const users = new Map<string, string>()
  const conversations = new Map<string, string>()
  const threads = new Map<string, ThreadMessage[]>()
  const lookups: string[] = []
  const sockets: ServerWebSocket<{ appToken: string }>[] = []
  const failPostAttempts = new Set<number>()
  const notInChannel = new Set<string>()
  const identity = { teamId: 'T1', botId: 'B1', botUserId: 'UBOT1' }
  let attempts = 0
  let opened = 0
  let closed = 0
  const deaf = options.deaf
    ? startDeafSocket(
        () => void (opened += 1),
        () => void (closed += 1),
      )
    : undefined
  // すべてのアドレスで待つと、macOS は 127.0.0.1 で待つ別のプロセスのポートも渡し、apiBase への要求はそちらに届く。
  const listener = Bun.serve<{ appToken: string }>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, self) {
      const url = new URL(request.url)
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
      if (url.pathname === '/ws')
        return self.upgrade(request, { data: { appToken: url.searchParams.get('app') ?? '' } })
          ? undefined
          : new Response('no')
      if (url.pathname === '/api/apps.connections.open')
        return Response.json({
          ok: true,
          url: `ws://127.0.0.1:${deaf?.port ?? self.port}/ws?app=${encodeURIComponent(token)}`,
        })
      if (url.pathname === '/api/auth.test')
        return Response.json({
          ok: true,
          team_id: identity.teamId,
          bot_id: identity.botId,
          user_id: identity.botUserId,
        })
      if (url.pathname === '/api/users.info') {
        lookups.push(`users.info ${url.searchParams.get('user')}`)
        const name = users.get(url.searchParams.get('user') ?? '')
        return Response.json(
          name
            ? { ok: true, user: { name, profile: { display_name: name } } }
            : { ok: false, error: 'user_not_found' },
        )
      }
      if (url.pathname === '/api/conversations.info') {
        lookups.push(`conversations.info ${url.searchParams.get('channel')}`)
        const name = conversations.get(url.searchParams.get('channel') ?? '')
        return Response.json(
          name ? { ok: true, channel: { name } } : { ok: false, error: 'channel_not_found' },
        )
      }
      if (url.pathname === '/api/conversations.replies') {
        const channel = url.searchParams.get('channel') ?? ''
        const root = url.searchParams.get('ts') ?? ''
        lookups.push(`conversations.replies ${channel} ${root}`)
        const messages = threads.get(`${channel}:${root}`)
        return Response.json(
          messages ? { ok: true, messages } : { ok: false, error: 'thread_not_found' },
        )
      }
      if (url.pathname === '/api/agents.sessions.setStatus') {
        statuses.push({ ...SessionStatus.parse(await request.json()), token })
        return Response.json(failStatus.value ? { ok: false, error: 'ratelimited' } : { ok: true })
      }
      if (url.pathname === '/api/chat.postEphemeral') {
        ephemerals.push({ ...Ephemeral.parse(await request.json()), token })
        return Response.json({ ok: true })
      }
      if (url.pathname === '/api/chat.update') {
        updates.push({ ...Update.parse(await request.json()), token })
        return Response.json(
          updateError.value === undefined ? { ok: true } : { ok: false, error: updateError.value },
        )
      }
      if (url.pathname === '/api/chat.delete') {
        deletes.push({ ...Delete.parse(await request.json()), token })
        return Response.json({ ok: true })
      }
      if (url.pathname === '/api/views.open') {
        views.push({ ...ViewOpen.parse(await request.json()), token })
        return Response.json({ ok: true })
      }
      if (url.pathname === '/api/chat.postMessage') {
        attempts += 1
        if (failPostAttempts.has(attempts))
          return Response.json({ ok: false, error: 'ratelimited' })
        const post = Post.parse(await request.json())
        if (notInChannel.has(post.channel))
          return Response.json({ ok: false, error: 'not_in_channel' })
        // 本物の Slack と同じく、利用者の id を渡すと app との DM（U1 なら D1）に投稿して、その channel を返す。
        const channel = post.channel.startsWith('U') ? `D${post.channel.slice(1)}` : post.channel
        // 本物の Slack と同じく、投稿ごとに違う ts を返す。
        const ts = `${1_700_000_000 + posts.length}.000100`
        posts.push({ ...post, channel, token, ts })
        return Response.json({ ok: true, ts, channel })
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open(ws) {
        opened += 1
        sockets.push(ws)
        ws.send(JSON.stringify({ type: 'hello' }))
      },
      message(_ws, data) {
        acks.push(Ack.parse(JSON.parse(String(data))))
      },
      close() {
        closed += 1
      },
    },
  })
  return {
    apiBase: `http://127.0.0.1:${listener.port}/api`,
    posts,
    acks,
    updates,
    deletes,
    updateError,
    views,
    ephemerals,
    statuses,
    failStatus,
    users,
    conversations,
    threads,
    lookups,
    failPostAttempts,
    notInChannel,
    identity,
    connections: () => opened,
    openConnections: () => opened - closed,
    sendStop: (stop, appToken) =>
      sockets
        .findLast((ws) => appToken === undefined || ws.data.appToken === appToken)
        ?.send(
          JSON.stringify({
            type: 'events_api',
            envelope_id: stop.envelopeId,
            payload: {
              event: {
                type: 'agent_session_stopped',
                channel: stop.channel,
                user: stop.user,
                thread_ts: stop.threadTs,
                streaming_message_ts: [],
                event_ts: '1700000000.000200',
              },
            },
          }),
        ),
    sendAction: (action, appToken) =>
      sockets
        .findLast((ws) => appToken === undefined || ws.data.appToken === appToken)
        ?.send(
          JSON.stringify({
            type: 'interactive',
            envelope_id: `act-${(actions += 1)}`,
            payload: {
              type: 'block_actions',
              user: { id: action.user },
              trigger_id: action.triggerId ?? 'trigger-1',
              container: { channel_id: action.channel, message_ts: action.messageTs },
              actions: [{ action_id: action.actionId, value: action.value }],
            },
          }),
        ),
    sendSubmit: (submit, appToken) =>
      sockets
        .findLast((ws) => appToken === undefined || ws.data.appToken === appToken)
        ?.send(
          JSON.stringify({
            type: 'interactive',
            envelope_id: `act-${(actions += 1)}`,
            payload: {
              type: 'view_submission',
              user: { id: submit.user },
              view: {
                callback_id: submit.view.callback_id,
                private_metadata: submit.view.private_metadata,
                state: {
                  values: {
                    candidate: {
                      candidate: {
                        type: 'radio_buttons',
                        selected_option: { value: submit.selected },
                      },
                    },
                  },
                },
              },
            },
          }),
        ),
    send: (message, appToken) =>
      sockets
        .findLast((ws) => appToken === undefined || ws.data.appToken === appToken)
        ?.send(JSON.stringify(message)),
    sendRaw: (frame) => sockets.at(-1)?.send(frame),
    stop: () => {
      deaf?.stop(true)
      void listener.stop(true)
    },
  }
}
