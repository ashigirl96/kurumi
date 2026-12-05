import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// skill の置き場所は workspace の外なので、パッケージ名では解決できない。
import { fakeSlack } from '../../../../packages/slack-channel/src/testing.ts'

const usage = `usage: bun slack.ts <run-dir> <command>
  serve                                   fake Slack + control server (up.sh starts it)
  status                                  open connections and counts
  dm <text> [--user U1]                   DM to the bot (channel D1)
  apps                                    apps made through the API (slack create-app, agent create): id, name, deleted, icon bytes, token count
  mention <channel> <text> [--user U1]    channel message that mentions the bot
  say <channel> <text> [--user U1]        channel message without a mention
                                          dm, mention and say take [--thread <root ts>] to reply in a thread,
                                          [--app <app id or app token>] to send to that app's Socket Mode connection
                                          (default: the last one; the default agent's app token is xapp-verify),
                                          and [--file <path>] to attach a file (file_share)
  seed history <channel> <json>          set the messages conversations.history returns for a channel (a JSON array of {ts,user,text})
  seed thread <channel> <root ts> <json>  set the messages conversations.replies returns for a thread (root included)
  seed channel <channel> <name> [private]  name a channel for conversations.info (and mark it private)
  reads                                   conversations.* / users.info calls the host made, one per line
  uploads                                 files the host uploaded: id, name, bytes, sha256, channel, thread
  downloads                               file ids the host downloaded, and whether a bot token came with each
  posts [--since N]                       chat.postMessage bodies (with blocks when present), one JSON per line
  ephemerals                              chat.postEphemeral bodies
  statuses                                agents.sessions.setStatus bodies (the Working Indicator)
  stop <channel> <anchor ts> [--user U1]  press stop on the Working Indicator (agent_session_stopped); takes --app
  buttons [--since N]                     buttons of posts: channel, ts, action_id, value, label
  press <channel> <ts> <action_id> <value> [--user U1]  press a button (block_actions); takes --app
  views                                   views.open bodies (modals), one JSON per line
  submit <option value> [--view N] [--user U1]  submit modal N (default: the last) with that option; takes --app
  shortcut [--user U1]                    press the global shortcut "Agent を作る" (callback_id create_agent) on an app (see --app)
  create-agent <name> [--from kurumi] [--user U1]  submit its modal with that name; the answer to the modal is the ack line in evidence/slack.jsonl
  updates                                 chat.update bodies (rewritten posts, with blocks when present)
  wait <regex> [--since N] [--timeout 240]  wait for a post whose text matches
  hold <api method> [--nth 1] [--after]   hold the nth call of that method from now until release; --after lets the fake
                                          Slack handle it first (the post exists but the host never hears back)
  release                                 answer the held call with 503 and stop holding`

const [runDir, command, ...rest] = process.argv.slice(2)
if (!runDir || !command) {
  console.error(usage)
  process.exit(2)
}
const flag = (name: string, fallback: string) => {
  const i = rest.indexOf(`--${name}`)
  if (i === -1) return fallback
  const value = rest[i + 1] ?? fallback
  rest.splice(i, 2)
  return value
}
const field = (o: unknown, key: string): unknown =>
  typeof o === 'object' && o !== null ? Reflect.get(o, key) : undefined
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
const lines = (items: readonly unknown[]) => items.map((i) => `${JSON.stringify(i)}\n`).join('')
const ts = () => `${Date.now() / 1000}`
const noConnection = (appToken: string | undefined) =>
  new Response(`no open Socket Mode connection for app ${appToken ?? '(any)'}`, { status: 404 })

if (command === 'serve') {
  const slack = fakeSlack()
  slack.users.set('U1', 'verify-user')
  slack.users.set('U2', 'verify-other')
  slack.conversations.set('C1', 'verify-channel')
  const evidence = join(runDir, 'evidence', 'slack.jsonl')
  const record = (kind: string, body: unknown) =>
    appendFileSync(evidence, `${JSON.stringify({ time: new Date().toISOString(), kind, body })}\n`)
  const appOf = (token: string) => [...slack.apps.values()].find((a) => a.botToken === token)?.id
  const posts = () =>
    slack.posts.map((p) => ({
      app: appOf(p.token),
      channel: p.channel,
      ts: p.ts,
      thread_ts: p.thread_ts,
      text: p.text,
      blocks: p.blocks,
    }))
  // 偽の Slack は届いたものを配列に積むだけなので、証拠を逃さないよう追いかけて書き出す。
  const statuses = () =>
    slack.statuses.map((s) => ({ channel: s.channel_id, thread_ts: s.thread_ts, status: s.status }))
  const buttons = (since: number) =>
    slack.posts.slice(since).flatMap((p) =>
      (p.blocks ?? []).flatMap((b) =>
        (Array.isArray(b.elements) ? b.elements : [])
          .filter((e) => field(e, 'type') === 'button')
          .map((e) => ({
            channel: p.channel,
            ts: p.ts,
            action_id: str(field(e, 'action_id')),
            value: str(field(e, 'value')),
            label: str(field(field(e, 'text'), 'text')),
          })),
      ),
    )
  const views = () => slack.views.map((v) => ({ trigger_id: v.trigger_id, view: v.view }))
  const updates = () =>
    slack.updates.map((u) => ({ channel: u.channel, ts: u.ts, text: u.text, blocks: u.blocks }))
  let seen = { posts: 0, ephemerals: 0, acks: 0, statuses: 0, views: 0, updates: 0 }
  setInterval(() => {
    for (const p of posts().slice(seen.posts)) record('post', p)
    for (const e of slack.ephemerals.slice(seen.ephemerals)) record('ephemeral', e)
    for (const a of slack.acks.slice(seen.acks)) record('ack', a)
    for (const s of statuses().slice(seen.statuses)) record('status', s)
    for (const v of views().slice(seen.views)) record('view', v)
    for (const u of updates().slice(seen.updates)) record('update', u)
    seen = {
      posts: slack.posts.length,
      ephemerals: slack.ephemerals.length,
      acks: slack.acks.length,
      statuses: slack.statuses.length,
      views: slack.views.length,
      updates: slack.updates.length,
    }
  }, 200)
  // 配達の途中で Host を止める確かめのため、Host の API の呼び出しは、1 つを止めておける中継を通す。Socket Mode の接続は中継を通らない。
  const hold = { method: '', remaining: 0, after: false, waiting: [] as (() => void)[] }
  const relay = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const method = url.pathname.replace('/api/', '')
      const held = hold.method === method && --hold.remaining === 0
      const body = request.method === 'GET' ? undefined : await request.arrayBuffer()
      const forward = () =>
        fetch(new URL(url.pathname + url.search, slack.origin), {
          method: request.method,
          headers: request.headers,
          body,
        })
      if (!held) return forward()
      if (hold.after) await forward()
      record('hold', { method, after: hold.after })
      await new Promise<void>((resolve) => hold.waiting.push(resolve))
      record('dropped', { method })
      return new Response('dropped', { status: 503 })
    },
  })
  const appTokenOf = (app: string | null) =>
    app ? (slack.apps.get(app)?.appTokens.at(-1) ?? app) : undefined
  let seq = 0
  const control = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const since = Number(url.searchParams.get('since') ?? '0')
      if (url.pathname === '/status')
        return new Response(
          lines([
            {
              open: slack.openConnections(),
              posts: slack.posts.length,
              ephemerals: slack.ephemerals.length,
              acks: slack.acks.length,
            },
          ]),
        )
      if (url.pathname === '/posts') return new Response(lines(posts().slice(since)))
      if (url.pathname === '/apps')
        return new Response(
          lines(
            [...slack.apps.values()].map((a) => ({
              id: a.id,
              name: a.name,
              deleted: a.deleted,
              icon: a.icon,
              tokens: a.appTokens.length,
            })),
          ),
        )
      if (url.pathname === '/match') {
        const pattern = new RegExp(url.searchParams.get('pattern') ?? '.', 'i')
        return new Response(
          lines(
            posts()
              .slice(since)
              .filter((p) => pattern.test(p.text)),
          ),
        )
      }
      if (url.pathname === '/ephemerals') return new Response(lines(slack.ephemerals))
      if (url.pathname === '/file') {
        const id = url.searchParams.get('id') ?? ''
        const file = {
          name: url.searchParams.get('name') ?? 'file',
          mimetype: url.searchParams.get('mimetype') ?? 'application/octet-stream',
          content: new Uint8Array(await request.arrayBuffer()),
        }
        slack.files.set(id, file)
        record('file', { id, name: file.name, mimetype: file.mimetype, bytes: file.content.length })
        return new Response(lines([{ id }]))
      }
      if (url.pathname === '/uploads')
        return new Response(
          lines(
            slack.uploads.map((u) => ({
              id: u.id,
              name: u.name,
              bytes: u.content.length,
              sha256: new Bun.CryptoHasher('sha256').update(u.content).digest('hex'),
              channel: u.channel,
              thread_ts: u.threadTs,
            })),
          ),
        )
      if (url.pathname === '/seed') {
        const body: unknown = await request.json()
        const kind = str(field(body, 'kind'))
        if (kind === 'channel') {
          const id = str(field(body, 'channel')) ?? ''
          slack.conversations.set(id, str(field(body, 'name')) ?? id)
          if (field(body, 'private') === true) slack.privates.add(id)
          record('seed', { kind, channel: id })
          return new Response(lines([{ kind, channel: id }]))
        }
        const channel = str(field(body, 'channel')) ?? ''
        const root = str(field(body, 'root'))
        const raw = field(body, 'messages')
        const messages = (Array.isArray(raw) ? raw : []).map((m) => {
          const user = str(field(m, 'user'))
          const text = str(field(m, 'text'))
          return {
            ts: str(field(m, 'ts')) ?? '',
            ...(user !== undefined && { user }),
            ...(text !== undefined && { text }),
          }
        })
        if (kind === 'history') slack.history.set(channel, messages)
        else slack.threads.set(`${channel}:${root}`, messages)
        record('seed', { kind, channel, root, count: messages.length })
        return new Response(lines([{ kind, channel, root, count: messages.length }]))
      }
      if (url.pathname === '/reads')
        return new Response(lines(slack.lookups.map((lookup) => ({ lookup }))))
      if (url.pathname === '/downloads')
        return new Response(
          lines(
            slack.downloads.map((d) => ({ id: d.id, withBotToken: d.token.startsWith('xoxb-') })),
          ),
        )
      if (url.pathname === '/hold') {
        hold.method = url.searchParams.get('method') ?? ''
        hold.remaining = Number(url.searchParams.get('nth') ?? '1')
        hold.after = url.searchParams.get('after') === '1'
        return new Response(
          lines([{ method: hold.method, nth: hold.remaining, after: hold.after }]),
        )
      }
      if (url.pathname === '/release') {
        hold.method = ''
        const released = hold.waiting.splice(0)
        for (const resolve of released) resolve()
        return new Response(lines([{ released: released.length }]))
      }
      if (url.pathname === '/statuses') return new Response(lines(statuses()))
      if (url.pathname === '/buttons') return new Response(lines(buttons(since)))
      if (url.pathname === '/views') return new Response(lines(views()))
      if (url.pathname === '/updates') return new Response(lines(updates()))
      if (url.pathname === '/press' || url.pathname === '/submit') {
        if (slack.openConnections() === 0)
          return new Response('no open connection', { status: 409 })
        const body: unknown = await request.json()
        const arg = (key: string) => str(field(body, key)) ?? ''
        const user = arg('user') || 'U1'
        const appToken = appTokenOf(url.searchParams.get('app'))
        if (url.pathname === '/press') {
          seq += 1
          const action = {
            user,
            channel: arg('channel'),
            messageTs: arg('ts'),
            actionId: arg('action_id'),
            value: arg('value'),
            triggerId: `verify-trigger-${seq}`,
          }
          if (!slack.sendAction(action, appToken)) return noConnection(appToken)
          record('press', action)
          return new Response(lines([action]))
        }
        const index = Number(arg('view') || '-1')
        const view = Number.isInteger(index) ? slack.views.at(index) : undefined
        if (!view) return new Response('no such view', { status: 404 })
        const submit = { user, view: view.view, selected: arg('selected') }
        if (!slack.sendSubmit(submit, appToken)) return noConnection(appToken)
        record('submit', submit)
        return new Response(
          lines([{ user, trigger_id: view.trigger_id, selected: submit.selected }]),
        )
      }
      if (url.pathname === '/send') {
        if (slack.openConnections() === 0)
          return new Response('no open connection', { status: 409 })
        seq += 1
        const envelope: unknown = await request.json()
        const sent = { ...Object(envelope), envelope_id: `verify-${seq}` }
        const appToken = appTokenOf(url.searchParams.get('app'))
        if (!slack.send(sent, appToken)) return noConnection(appToken)
        record('sent', sent)
        return new Response(lines([{ envelope_id: sent.envelope_id }]))
      }
      return new Response('not found', { status: 404 })
    },
  })
  writeFileSync(join(runDir, 'slack.api'), `http://127.0.0.1:${relay.port}/api`)
  writeFileSync(join(runDir, 'slack.control'), `http://127.0.0.1:${control.port}`)
  console.log(`fake Slack ${slack.apiBase}, control http://127.0.0.1:${control.port}`)
} else {
  const control = readFileSync(join(runDir, 'slack.control'), 'utf8').trim()
  const get = async (path: string) => (await fetch(`${control}${path}`)).text()
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${control}${path}`, { method: 'POST', body: JSON.stringify(body) })
    if (r.status === 409) {
      console.error('no open Socket Mode connection: the host is not connected')
      process.exit(1)
    }
    if (!r.ok) {
      console.error(await r.text())
      process.exit(1)
    }
    process.stdout.write(await r.text())
  }
  const app = flag('app', '') || undefined
  const toApp = app ? `?app=${encodeURIComponent(app)}` : ''
  const send = (envelope: unknown) => post(`/send${toApp}`, envelope)
  const attach = async (path: string) => {
    const content = Bun.file(path)
    const id = `FV${Date.now()}`
    const name = path.split('/').pop() ?? 'file'
    const mimetype = content.type.split(';')[0] ?? 'application/octet-stream'
    const query = new URLSearchParams({ id, name, mimetype })
    const r = await fetch(`${control}/file?${query.toString()}`, { method: 'POST', body: content })
    if (!r.ok) {
      console.error(await r.text())
      process.exit(1)
    }
    return { id, name, mimetype, size: content.size }
  }
  const message = async (channel: string, text: string, user: string, kind: 'im' | 'channel') => {
    const files = file === undefined ? undefined : [await attach(file)]
    await send({
      type: 'events_api',
      payload: {
        event: {
          type: 'message',
          ...(files && { subtype: 'file_share', files }),
          user,
          text,
          channel,
          channel_type: kind,
          ts: ts(),
          ...(thread !== undefined && { thread_ts: thread }),
        },
      },
    })
  }
  const user = flag('user', 'U1')
  const since = flag('since', '0')
  const thread = flag('thread', '') || undefined
  const file = flag('file', '') || undefined
  if (command === 'status') process.stdout.write(await get('/status'))
  else if (command === 'dm') await message('D1', rest.join(' '), user, 'im')
  else if (command === 'mention') {
    const [channel = 'C1', ...words] = rest
    // 既定の Agent の app（トークンで指す）の bot は UBOT1、API で作った app の bot は UB-<app id>。
    const bot = app && !app.startsWith('xapp-') ? `UB-${app}` : 'UBOT1'
    await message(channel, `<@${bot}> ${words.join(' ')}`, user, 'channel')
  } else if (command === 'say') {
    const [channel = 'C1', ...words] = rest
    await message(channel, words.join(' '), user, 'channel')
  } else if (command === 'posts') process.stdout.write(await get(`/posts?since=${since}`))
  else if (command === 'apps') process.stdout.write(await get('/apps'))
  else if (command === 'ephemerals') process.stdout.write(await get('/ephemerals'))
  else if (command === 'uploads') process.stdout.write(await get('/uploads'))
  else if (command === 'reads') process.stdout.write(await get('/reads'))
  else if (command === 'seed') {
    const [kind, channel, ...more] = rest
    const channelName = kind === 'channel' ? more[0] : undefined
    const messages = kind === 'channel' ? undefined : more.pop()
    if (channelName)
      await post('/seed', { kind, channel, name: channelName, private: more[1] === 'private' })
    else if ((kind !== 'history' && kind !== 'thread') || !channel || !messages) {
      console.error(usage)
      process.exit(2)
    } else await post('/seed', { kind, channel, root: more[0], messages: JSON.parse(messages) })
  } else if (command === 'downloads') process.stdout.write(await get('/downloads'))
  else if (command === 'statuses') process.stdout.write(await get('/statuses'))
  else if (command === 'buttons') process.stdout.write(await get(`/buttons?since=${since}`))
  else if (command === 'views') process.stdout.write(await get('/views'))
  else if (command === 'updates') process.stdout.write(await get('/updates'))
  else if (command === 'press') {
    const [channel, messageTs, actionId, value] = rest
    if (!channel || !messageTs || !actionId || value === undefined) {
      console.error(usage)
      process.exit(2)
    }
    await post(`/press${toApp}`, { channel, ts: messageTs, action_id: actionId, value, user })
  } else if (command === 'submit') {
    const view = flag('view', '-1')
    if (rest[0] === undefined) {
      console.error(usage)
      process.exit(2)
    }
    await post(`/submit${toApp}`, { selected: rest[0], view, user })
  } else if (command === 'shortcut') {
    await send({
      type: 'interactive',
      payload: {
        type: 'shortcut',
        callback_id: 'create_agent',
        user: { id: user },
        trigger_id: `verify-trigger-${ts()}`,
      },
    })
  } else if (command === 'create-agent') {
    const from = flag('from', 'kurumi')
    if (rest[0] === undefined) {
      console.error(usage)
      process.exit(2)
    }
    await send({
      type: 'interactive',
      payload: {
        type: 'view_submission',
        user: { id: user },
        view: {
          callback_id: 'create_agent',
          state: {
            values: {
              agent_name: { agent_name: { type: 'plain_text_input', value: rest[0] } },
              agent_from: {
                agent_from: { type: 'static_select', selected_option: { value: from } },
              },
            },
          },
        },
      },
    })
  } else if (command === 'stop') {
    const [channel = 'D1', anchor] = rest
    if (!anchor) {
      console.error(usage)
      process.exit(2)
    }
    await send({
      type: 'events_api',
      payload: {
        event: {
          type: 'agent_session_stopped',
          channel,
          user,
          thread_ts: anchor,
          streaming_message_ts: [],
          event_ts: ts(),
        },
      },
    })
  } else if (command === 'hold') {
    const nth = flag('nth', '1')
    const after = rest.includes('--after')
    const method = rest.find((word) => !word.startsWith('--'))
    if (!method) {
      console.error(usage)
      process.exit(2)
    }
    process.stdout.write(
      await get(
        `/hold?${new URLSearchParams({ method, nth, after: after ? '1' : '0' }).toString()}`,
      ),
    )
  } else if (command === 'release') process.stdout.write(await get('/release'))
  else if (command === 'wait') {
    const timeout = Number(flag('timeout', '240')) * 1000
    const pattern = encodeURIComponent(rest[0] ?? '.')
    const started = Date.now()
    for (;;) {
      const hit = (await get(`/match?since=${since}&pattern=${pattern}`)).split('\n')[0]
      if (hit) {
        console.log(`${hit}\t${(Date.now() - started) / 1000}s`)
        break
      }
      if (Date.now() - started > timeout) {
        console.error(`timed out after ${timeout / 1000}s; posts since ${since}:`)
        process.stderr.write(await get(`/posts?since=${since}`))
        process.exit(1)
      }
      await Bun.sleep(500)
    }
  } else {
    console.error(usage)
    process.exit(2)
  }
}
