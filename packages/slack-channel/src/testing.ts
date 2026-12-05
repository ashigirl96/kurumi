import type { Deliver, OutboundToDeliver } from '@kurumi/agent-runtime/runtime'
import type { ServerWebSocket } from 'bun'
import { Effect } from 'effect'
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
const Manifest = z.looseObject({
  display_information: z.looseObject({ name: z.string().min(1) }),
  features: z.looseObject({ shortcuts: z.array(z.looseObject({})).optional() }).optional(),
  oauth_config: z
    .looseObject({ scopes: z.looseObject({ bot: z.array(z.string()).optional() }).optional() })
    .optional(),
})

/** 本物の Slack と同じく、ショートカットは `commands` の bot scope が無い manifest を断る */
const manifestError = (manifest: z.infer<typeof Manifest>) =>
  (manifest.features?.shortcuts?.length ?? 0) > 0 &&
  !manifest.oauth_config?.scopes?.bot?.includes('commands')
    ? 'invalid_manifest'
    : undefined

const botScopesOf = (manifest: z.infer<typeof Manifest>) =>
  JSON.stringify(manifest.oauth_config?.scopes?.bot ?? [])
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

const CompleteUpload = z.object({
  files: z.array(z.object({ id: z.string(), title: z.string().optional() })),
  channel_id: z.string(),
  thread_ts: z.string().optional(),
})

type FakeFile = {
  readonly name: string
  readonly mimetype: string
  readonly content: string | Uint8Array
}

type ThreadMessage = {
  readonly ts: string
  readonly user?: string
  readonly text?: string
  readonly bot_id?: string
  readonly subtype?: string
  readonly files?: Record<string, unknown>[]
}

/** `apps.manifest.create` で作った app。トークンは、`apps.developerInstall` が返したものだけが通る */
type FakeApp = {
  readonly id: string
  readonly name: string
  readonly botToken: string
  readonly appTokens: string[]
  /** 最後の `apps.developerInstall` で bot に与えた scope。bot のトークンの `auth.test` が `x-oauth-scopes` で返す */
  botScopes: string[]
  /** `apps.icon.set` で受けた画像の大きさ（バイト） */
  icon?: number
  /** `apps.manifest.create` と `apps.manifest.update` で受けた manifest */
  manifest: Record<string, unknown>
  deleted: boolean
}

export type FakeSlack = {
  readonly apiBase: string
  /** 設定トークンで作った app */
  readonly apps: Map<string, FakeApp>
  /** App Configuration Token。`expired` を立てると、設定トークンで呼ぶメソッドは `token_expired` を返す */
  readonly configToken: {
    access: string
    refresh: string
    expired: boolean
    rotations: number
    teamId: string
  }
  /** `tooling.tokens.rotate` が回した後、応答を遅らせる（ミリ秒）。回した後に古いトークンで呼ぶ、同時の呼び出しを重ねるため */
  readonly rotateDelayMs: { value: number }
  /** メソッドごとに、次の呼び出しから 1 つずつ使う失敗。名前は `ok: false` の応答、数は JSON でない HTML のその状態の応答。使い切ると、また成功する */
  readonly failNext: Map<string, (string | number)[]>
  /** 設定トークンで呼んだメソッドの記録。`apps.manifest.create <name>` のように、メソッドと対象を並べる */
  readonly provisioned: string[]
  readonly posts: (z.infer<typeof Post> & { readonly token: string; readonly ts: string })[]
  readonly acks: z.infer<typeof Ack>[]
  /** `chat.update` の呼び出し */
  readonly updates: (z.infer<typeof Update> & { readonly token: string })[]
  /** `views.open` の呼び出し（履歴には投稿されない） */
  readonly views: (z.infer<typeof ViewOpen> & { readonly token: string })[]
  readonly ephemerals: (z.infer<typeof Ephemeral> & { readonly token: string })[]
  readonly statuses: (z.infer<typeof SessionStatus> & { readonly token: string })[]
  readonly failStatus: { value: boolean }
  readonly users: Map<string, string>
  readonly conversations: Map<string, string>
  /** `conversations.info` が DM（`im`）か 3 人以上の DM（`mpim`）と答える会話 */
  readonly directs: Map<string, 'im' | 'mpim'>
  /** `conversations.info` が非公開（`is_private`）と答えるチャンネル */
  readonly privates: Set<string>
  /** `conversations.info` が `is_private` を答えに含めないチャンネル */
  readonly unknownPrivacy: Set<string>
  /** スレッドの発言（根を含む）。キーは `<チャンネルの id>:<根の ts>`。無いスレッドは thread_not_found */
  readonly threads: Map<string, ThreadMessage[]>
  /** `conversations.history` が返す会話の発言。キーはチャンネルの id。無い会話は channel_not_found、`notInChannel` の会話は not_in_channel */
  readonly history: Map<string, ThreadMessage[]>
  /** `files.info` とダウンロードが返すファイル。キーは file id */
  readonly files: Map<string, FakeFile>
  /** ダウンロードの転送先。キーは file id で、値の URL へ 302 を返す */
  readonly fileRedirects: Map<string, string>
  /** ダウンロードの要求。`token` は付いていた Bearer */
  readonly downloads: { readonly id: string; readonly token: string }[]
  /** `files.completeUploadExternal` で確定したアップロード */
  readonly uploads: {
    readonly id: string
    readonly name: string
    readonly title: string | undefined
    readonly content: Uint8Array
    readonly channel: string
    readonly threadTs: string | undefined
    readonly token: string
  }[]
  /** `files.getUploadURLExternal` から数えた番号が入ると、確定が失敗する */
  readonly failUploadAttempts: Set<number>
  /** `chat.update` の呼び出しを 1 から数えた番号が入ると、その呼び出しは失敗し、記録されない */
  readonly failUpdateAttempts: Set<number>
  readonly origin: string
  /** 読むメソッドの呼び出しの記録。`users.info U1` のように、メソッドと対象を並べる */
  readonly lookups: string[]
  readonly failPostAttempts: Set<number>
  readonly notInChannel: Set<string>
  readonly identity: { teamId: string; botId: string; botUserId: string; url: string }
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
  ) => boolean
  /** グローバルショートカットの押下（Socket Mode の `interactive` の封筒） */
  readonly sendShortcut: (
    shortcut: { user: string; callbackId: string; triggerId?: string },
    appToken?: string,
  ) => void
  /** モーダルの確定（`view_submission`）。`values` は、ブロックの id、操作の id の順に、入力の値を並べる */
  readonly sendViewSubmit: (
    submit: {
      user: string
      callbackId: string
      values: Record<string, Record<string, Record<string, unknown>>>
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
  ) => boolean
  /** 送り先の接続が無ければ false */
  readonly send: (message: Record<string, unknown>, appToken?: string) => boolean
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
  const views: FakeSlack['views'] = []
  let actions = 0
  const ephemerals: FakeSlack['ephemerals'] = []
  const statuses: FakeSlack['statuses'] = []
  const failStatus = { value: false }
  const users = new Map<string, string>()
  const conversations = new Map<string, string>()
  const directs = new Map<string, 'im' | 'mpim'>()
  const privates = new Set<string>()
  const unknownPrivacy = new Set<string>()
  const threads = new Map<string, ThreadMessage[]>()
  const history = new Map<string, ThreadMessage[]>()
  const lookups: string[] = []
  const files = new Map<string, FakeFile>()
  const fileRedirects = new Map<string, string>()
  const downloads: FakeSlack['downloads'] = []
  const uploads: FakeSlack['uploads'] = []
  const failUploadAttempts = new Set<number>()
  const failUpdateAttempts = new Set<number>()
  let updateCount = 0
  const pendingUploads = new Map<string, { name: string; content: Uint8Array }>()
  let uploadCount = 0
  const sockets: ServerWebSocket<{ appToken: string }>[] = []
  const failPostAttempts = new Set<number>()
  const notInChannel = new Set<string>()
  const identity = {
    teamId: 'T1',
    botId: 'B1',
    botUserId: 'UBOT1',
    url: 'https://kurumi-test.slack.com/',
  }
  const apps = new Map<string, FakeApp>()
  const configToken = {
    access: 'xoxe.xoxp-1-config',
    refresh: 'xoxe-1-config',
    expired: false,
    rotations: 0,
    teamId: identity.teamId,
  }
  const rotateDelayMs = { value: 0 }
  const failNext = new Map<string, (string | number)[]>()
  const provisioned: string[] = []
  let appCount = 0
  const ownerOf = (token: string) =>
    [...apps.values()].find((a) => a.botToken === token || a.appTokens.includes(token))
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
      const failure = failNext.get(url.pathname.slice('/api/'.length))?.shift()
      if (typeof failure === 'number')
        return new Response('<html>unavailable</html>', {
          status: failure,
          headers: { 'content-type': 'text/html' },
        })
      if (failure !== undefined) return Response.json({ ok: false, error: failure })
      if (url.pathname === '/api/tooling.tokens.rotate') {
        const refresh = new URLSearchParams(await request.text()).get('refresh_token')
        if (refresh !== configToken.refresh)
          return Response.json({ ok: false, error: 'invalid_refresh_token' })
        configToken.rotations += 1
        configToken.access = `xoxe.xoxp-1-config-${configToken.rotations}`
        configToken.refresh = `xoxe-1-config-${configToken.rotations}`
        configToken.expired = false
        if (rotateDelayMs.value > 0) await Bun.sleep(rotateDelayMs.value)
        const now = Math.floor(Date.now() / 1000)
        return Response.json({
          ok: true,
          token: configToken.access,
          refresh_token: configToken.refresh,
          team_id: configToken.teamId,
          iat: now,
          exp: now + 43200,
        })
      }
      if (
        url.pathname === '/api/apps.manifest.create' ||
        url.pathname === '/api/apps.manifest.delete' ||
        url.pathname === '/api/apps.manifest.export' ||
        url.pathname === '/api/apps.manifest.update' ||
        url.pathname === '/api/apps.developerInstall' ||
        url.pathname === '/api/apps.icon.set' ||
        (url.pathname === '/api/auth.test' && token.startsWith('xoxe.'))
      ) {
        if (token !== configToken.access) return Response.json({ ok: false, error: 'invalid_auth' })
        if (configToken.expired) return Response.json({ ok: false, error: 'token_expired' })
        const method = url.pathname.slice('/api/'.length)
        if (method === 'auth.test')
          return Response.json({ ok: true, team_id: configToken.teamId, user_id: 'UCONFIG' })
        const type = request.headers.get('content-type') ?? ''
        const body: Record<string, unknown> = type.startsWith('application/json')
          ? z.record(z.string(), z.unknown()).parse(await request.json())
          : type.startsWith('multipart/')
            ? Object.fromEntries(await request.formData())
            : Object.fromEntries(new URLSearchParams(await request.text()))
        const appId = typeof body.app_id === 'string' ? body.app_id : ''
        const app = apps.get(appId)
        if (method === 'apps.manifest.create') {
          const manifest: unknown = JSON.parse(
            typeof body.manifest === 'string' ? body.manifest : 'null',
          )
          const name = Manifest.safeParse(manifest)
          if (!name.success || manifestError(name.data))
            return Response.json({ ok: false, error: 'invalid_manifest' })
          const id = `A${(appCount += 1)}`
          const created = name.data.display_information.name
          apps.set(id, {
            id,
            name: created,
            botToken: `xoxb-1-${id}`,
            appTokens: [],
            botScopes: [],
            manifest: name.data,
            deleted: false,
          })
          provisioned.push(`${method} ${created}`)
          return Response.json({ ok: true, app_id: id })
        }
        provisioned.push(`${method} ${appId}`)
        if (!app) return Response.json({ ok: false, error: 'app_not_found' })
        // 本物の Slack は、消した後の app に `no_permission` を返す。
        if (app.deleted) return Response.json({ ok: false, error: 'no_permission' })
        if (method === 'apps.manifest.delete') {
          app.deleted = true
          return Response.json({ ok: true })
        }
        if (method === 'apps.manifest.export')
          return Response.json({ ok: true, manifest: app.manifest })
        if (method === 'apps.manifest.update') {
          const updated = Manifest.safeParse(
            JSON.parse(typeof body.manifest === 'string' ? body.manifest : 'null'),
          )
          if (!updated.success || manifestError(updated.data))
            return Response.json({ ok: false, error: 'invalid_manifest' })
          const scopesChanged =
            botScopesOf(updated.data) !== botScopesOf(Manifest.parse(app.manifest))
          app.manifest = updated.data
          return Response.json({ ok: true, permissions_updated: scopesChanged })
        }
        if (method === 'apps.icon.set') {
          app.icon = body.file instanceof Blob ? body.file.size : 0
          return Response.json({ ok: true })
        }
        if (!Array.isArray(body.bot_scopes))
          return Response.json({ ok: false, error: 'invalid_arguments' })
        const appToken = `xapp-1-${app.id}-${app.appTokens.length + 1}`
        app.appTokens.push(appToken)
        app.botScopes = body.bot_scopes.map(String)
        return Response.json({
          ok: true,
          api_access_tokens: { bot: app.botToken, app_level: appToken, user: `xoxp-1-${app.id}` },
        })
      }
      const owner = ownerOf(token)
      if (url.pathname === '/api/apps.connections.open' && owner?.deleted)
        return Response.json({ ok: false, error: 'invalid_auth' })
      if (url.pathname === '/api/auth.test' && owner)
        return owner.deleted
          ? Response.json({ ok: false, error: 'invalid_auth' })
          : Response.json(
              {
                ok: true,
                team_id: configToken.teamId,
                bot_id: `B-${owner.id}`,
                user_id: `UB-${owner.id}`,
              },
              { headers: { 'x-oauth-scopes': owner.botScopes.join(',') } },
            )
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
          url: identity.url,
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
        const id = url.searchParams.get('channel') ?? ''
        lookups.push(`conversations.info ${id}`)
        const direct = directs.get(id)
        // 公開チャンネルは、参加していない bot にも会話の情報を返す。
        const known =
          conversations.has(id) ||
          direct !== undefined ||
          history.has(id) ||
          notInChannel.has(id) ||
          [...threads.keys()].some((key) => key.startsWith(`${id}:`))
        return Response.json(
          known
            ? {
                ok: true,
                channel: {
                  name: conversations.get(id) ?? id,
                  is_im: direct === 'im',
                  is_mpim: direct === 'mpim',
                  ...(!unknownPrivacy.has(id) && { is_private: privates.has(id) }),
                },
              }
            : { ok: false, error: 'channel_not_found' },
        )
      }
      if (url.pathname === '/api/conversations.replies') {
        const channel = url.searchParams.get('channel') ?? ''
        const root = url.searchParams.get('ts') ?? ''
        lookups.push(`conversations.replies ${channel} ${root}`)
        const messages = threads.get(`${channel}:${root}`)
        const limit = Number(url.searchParams.get('limit') ?? messages?.length ?? 0)
        return Response.json(
          messages
            ? { ok: true, messages: messages.slice(0, limit) }
            : { ok: false, error: 'thread_not_found' },
        )
      }
      if (url.pathname === '/api/conversations.history') {
        const channel = url.searchParams.get('channel') ?? ''
        const latest = url.searchParams.get('latest') ?? ''
        lookups.push(`conversations.history ${channel} ${latest}`)
        if (notInChannel.has(channel)) return Response.json({ ok: false, error: 'not_in_channel' })
        const messages = history.get(channel)
        const oldest = url.searchParams.get('oldest') ?? ''
        return Response.json(
          messages
            ? {
                ok: true,
                // 本物と同じに、新しい順に limit 件まで返す
                messages: messages
                  .filter(
                    (m) => (latest === '' || m.ts <= latest) && (oldest === '' || m.ts >= oldest),
                  )
                  .toSorted((a, b) => b.ts.localeCompare(a.ts))
                  .slice(0, Number(url.searchParams.get('limit') ?? messages.length)),
              }
            : { ok: false, error: 'channel_not_found' },
        )
      }
      if (url.pathname === '/api/files.info') {
        const id = url.searchParams.get('file') ?? ''
        lookups.push(`files.info ${id}`)
        const file = files.get(id)
        return Response.json(
          file
            ? {
                ok: true,
                file: {
                  id,
                  name: file.name,
                  mimetype: file.mimetype,
                  size: Buffer.from(file.content).length,
                  url_private_download: `${url.origin}/files-pri/${id}/download`,
                },
              }
            : { ok: false, error: 'file_not_found' },
        )
      }
      if (url.pathname.startsWith('/files-pri/')) {
        const id = url.pathname.split('/')[2] ?? ''
        downloads.push({ id, token })
        const redirect = fileRedirects.get(id)
        if (redirect) return new Response(null, { status: 302, headers: { location: redirect } })
        const file = files.get(id)
        return file
          ? new Response(file.content, { headers: { 'content-type': file.mimetype } })
          : new Response('no', { status: 404 })
      }
      if (url.pathname === '/api/files.getUploadURLExternal') {
        const form = new URLSearchParams(await request.text())
        uploadCount += 1
        const id = `FUP${uploadCount}`
        pendingUploads.set(id, { name: form.get('filename') ?? '', content: new Uint8Array() })
        return Response.json({
          ok: true,
          upload_url: `${url.origin}/upload/${id}`,
          file_id: id,
        })
      }
      if (url.pathname.startsWith('/upload/')) {
        const pending = pendingUploads.get(url.pathname.split('/')[2] ?? '')
        if (!pending) return new Response('no', { status: 404 })
        pending.content = new Uint8Array(await request.arrayBuffer())
        return new Response('OK - ' + pending.content.length)
      }
      if (url.pathname === '/api/files.completeUploadExternal') {
        const body = CompleteUpload.parse(await request.json())
        if (failUploadAttempts.has(uploadCount))
          return Response.json({ ok: false, error: 'ratelimited' })
        for (const file of body.files) {
          const pending = pendingUploads.get(file.id)
          if (!pending) return Response.json({ ok: false, error: 'file_not_found' })
          if (notInChannel.has(body.channel_id))
            return Response.json({ ok: false, error: 'not_in_channel' })
          uploads.push({
            id: file.id,
            name: pending.name,
            title: file.title,
            content: pending.content,
            channel: body.channel_id,
            threadTs: body.thread_ts,
            token,
          })
        }
        return Response.json({ ok: true })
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
        if (failUpdateAttempts.has(++updateCount))
          return Response.json({ ok: false, error: 'ratelimited' })
        updates.push({ ...Update.parse(await request.json()), token })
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
      close(ws) {
        closed += 1
        const index = sockets.indexOf(ws)
        if (index !== -1) sockets.splice(index, 1)
      },
    },
  })
  return {
    apiBase: `http://127.0.0.1:${listener.port}/api`,
    apps,
    configToken,
    rotateDelayMs,
    failNext,
    provisioned,
    posts,
    acks,
    updates,
    views,
    ephemerals,
    statuses,
    failStatus,
    users,
    conversations,
    threads,
    history,
    directs,
    privates,
    unknownPrivacy,
    files,
    fileRedirects,
    downloads,
    uploads,
    failUploadAttempts,
    failUpdateAttempts,
    origin: `http://127.0.0.1:${listener.port}`,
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
        ) !== undefined,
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
        ) !== undefined,
    sendShortcut: (shortcut, appToken) =>
      sockets
        .findLast((ws) => appToken === undefined || ws.data.appToken === appToken)
        ?.send(
          JSON.stringify({
            type: 'interactive',
            envelope_id: `act-${(actions += 1)}`,
            payload: {
              type: 'shortcut',
              callback_id: shortcut.callbackId,
              user: { id: shortcut.user },
              trigger_id: shortcut.triggerId ?? 'trigger-1',
            },
          }),
        ),
    sendViewSubmit: (submit, appToken) =>
      sockets
        .findLast((ws) => appToken === undefined || ws.data.appToken === appToken)
        ?.send(
          JSON.stringify({
            type: 'interactive',
            envelope_id: `act-${(actions += 1)}`,
            payload: {
              type: 'view_submission',
              user: { id: submit.user },
              view: { callback_id: submit.callbackId, state: { values: submit.values } },
            },
          }),
        ),
    send: (message, appToken) =>
      sockets
        .findLast((ws) => appToken === undefined || ws.data.appToken === appToken)
        ?.send(JSON.stringify(message)) !== undefined,
    sendRaw: (frame) => sockets.at(-1)?.send(frame),
    stop: () => {
      deaf?.stop(true)
      void listener.stop(true)
    },
  }
}

/** Agent Runtime の部分ごとの記録の代わりに、記録をメモリに持つ。呼ぶたびに記録から続きを出し、届いた投稿の ts を返す */
export const withLedger = (deliver: Deliver) => {
  const posted = new Map<number, string[]>()
  const files = new Map<number, number>()
  const run = (message: OutboundToDeliver) => {
    const mine = posted.get(message.id) ?? []
    posted.set(message.id, mine)
    return deliver(message, { posts: [...mine], files: files.get(message.id) ?? 0 }, (receipt) =>
      Effect.sync(() =>
        receipt.kind === 'post'
          ? void mine.push(receipt.platformMessageId)
          : void files.set(message.id, receipt.index + 1),
      ),
    ).pipe(Effect.map(() => [...mine]))
  }
  return Object.assign(run, { posted: (id: number) => [...(posted.get(id) ?? [])] })
}

/** ターンの後始末が DB を待たないよう、`gate` が開くまで配達を始めない配達 */
export const afterTurn =
  (gate: PromiseWithResolvers<void>, deliver: Deliver): Deliver =>
  (message, progress, record) =>
    Effect.promise(() => gate.promise).pipe(Effect.andThen(deliver(message, progress, record)))
