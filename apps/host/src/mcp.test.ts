import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import type { VerifyFetch } from '@kurumi/connections/verify'
import { type FakeTool, fakeUpstream, mcpResponder } from '@kurumi/credential-gateway/testing'

import { harness, tokens } from './cli-harness.ts'
import { fakeOAuth } from './fixtures/fake-oauth.ts'
import { stopHosts } from './host-test-kit.ts'
import { lockSupported } from './lock.ts'

let h: ReturnType<typeof harness>
const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = []
const cleanups: (() => void)[] = []
let sent = 0
beforeEach(() => {
  h = harness()
  sent = 0
})
afterEach(async () => {
  await stopHosts(children.splice(0))
  for (const c of cleanups.splice(0)) c()
  h.cleanup()
})

const serveFixture = join(import.meta.dir, 'fixtures/serve-host.ts')
const secret = 'made-up-mcp-credential-for-tests'
const mcpHost = 'mcp.example.test'
const mcpUrl = `https://${mcpHost}/mcp`

const tool = (name: string, description = name, extra: object = {}): FakeTool => ({
  name,
  description,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  ...extra,
})
let served: FakeTool[] = []
const server = (extra: object = {}) => {
  const upstream = fakeUpstream(
    mcpResponder({
      tools: () => served,
      token: secret,
      call: (name, args) => ({ name, args }),
      ...extra,
    }),
  )
  cleanups.push(upstream.stop)
  return upstream
}

/** CLI の問い合わせを、偽のサーバーへ振り向ける。名前は https の予約名のまま */
const via =
  (routes: Record<string, string>): VerifyFetch =>
  (url, init) => {
    const u = new URL(url)
    // 偽の認可サーバーが名乗る endpoint は、この機械の loopback
    const origin = u.hostname === '127.0.0.1' ? u.origin : routes[u.host]
    if (origin === undefined) return Promise.resolve(new Response('no route', { status: 404 }))
    return fetch(`${origin}${u.pathname}${u.search}`, {
      method: init.method,
      headers: init.headers,
      redirect: 'manual',
      ...(init.body !== undefined && { body: init.body }),
    })
  }

const setup = async () => {
  await h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  h.slack.identity.teamId = 'T1'
  h.slack.identity.botId = 'B1'
  await h.run(
    ['connection', 'add', 'app-a', '--from', 'slack-app', '--yes'],
    [tokens.app, tokens.bot],
  )
  await h.run(['migrate'])
  await h.run([
    'agent',
    'set',
    '--agent',
    'kurumi',
    '--model',
    'opus',
    '--git-name',
    'Kurumi',
    '--git-email',
    'k@example.com',
    '--slack-app',
    'app-a',
  ])
  await h.run(['assignment', 'add', 'claude', '--agent', 'kurumi', '--cli', '--allow'])
  await h.run(['set', '--slack-user', 'U1'])
}

const addRoute = (upstream: ReturnType<typeof fakeUpstream>, name = 'box') =>
  h.run(['connection', 'route', 'add', name, '--mcp', mcpUrl, '--yes'], [], {
    fetch: via({ [mcpHost]: upstream.origin }),
  })

const connection = async (upstream: ReturnType<typeof fakeUpstream>, name = 'box') => {
  expect(
    (
      await h.run(
        ['connection', 'add', name, '--destination', mcpHost, '--header', 'authorization'],
        [secret],
      )
    ).code,
  ).toBe(0)
  const added = await addRoute(upstream, name)
  expect(added.err).toBe('')
  expect(added.code).toBe(0)
  return added
}

const serveHost = (extra: object) => {
  const child = Bun.spawn(
    [
      'bun',
      serveFixture,
      JSON.stringify({ origin: h.origin, places: h.places, homePath: h.home }),
      h.slack.apiBase,
      'reply',
      JSON.stringify(extra),
    ],
    { stdout: 'pipe', stderr: 'pipe', detached: true },
  )
  children.push(child)
  return child
}

const until = async (what: string, condition: () => boolean) => {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

const dm = (n: number) => ({
  type: 'events_api',
  envelope_id: `e${n}`,
  payload: {
    event: {
      type: 'message',
      channel: 'D1',
      channel_type: 'im',
      ts: `${n}.1`,
      text: 'やあ',
      user: 'U1',
    },
  },
})

const step = (op: string, body: unknown) => ({
  kind: 'http' as const,
  url: `http://kurumi.invalid/v1/${op}`,
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
  say: true,
})
const callTool = (name: string, input: unknown = { text: 'hi' }) =>
  step('call', { connection: 'box', action: name, input })

const isApproval = (p: { blocks?: readonly { type: string }[] | undefined }) =>
  p.blocks?.some((b) => b.type === 'actions') === true
const press = (actionId: 'approval:always' | 'approval:deny', nth = 0) => {
  const post = h.slack.posts.filter(isApproval)[nth]!
  const id = /"value":"([0-9a-f-]{36})"/.exec(JSON.stringify(post.blocks))![1]!
  h.slack.sendAction({ user: 'U1', actionId, value: id, channel: post.channel, messageTs: post.ts })
}
const isReply = (p: { blocks?: readonly { type: string }[] | undefined; text?: string }) =>
  !isApproval(p) && /^\d{3} /.test(p.text ?? '')
const answers = () =>
  h.slack.posts.filter(isReply).map((p) => {
    const text = p.text ?? ''
    const i = text.indexOf(' ')
    const body: Record<string, any> = JSON.parse(
      text
        .slice(i + 1)
        .trimEnd()
        .split('\n')
        .at(-1)!,
    )
    return { status: Number(text.slice(0, i)), body }
  })
const turns = async (n = 1) => {
  for (let i = 0; i < n; i++) {
    const before = h.slack.posts.filter(isReply).length
    h.slack.send(dm((sent += 1)))
    await until(`reply ${sent}`, () => h.slack.posts.filter(isReply).length === before + 1)
  }
}

const rows = () => {
  const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>('select * from gateway_requests order by id').all()
  } finally {
    db.close()
  }
}
const toolRows = () =>
  rows().map((r) => [r['rpc_method'], r['tool'], r['decision'], r['outcome'], r['tool_changed']])

const ready = async (
  steps: object[][],
  assign: string[] = [],
  over: object = {},
  serverOver: object = {},
) => {
  await setup()
  const upstream = server(serverOver)
  await connection(upstream)
  await h.run(['assignment', 'add', 'box', '--agent', 'kurumi', ...assign])
  const host = serveHost({
    steps,
    upstreams: { [`${mcpHost}:443`]: upstream.origin },
    approvalTimeoutMs: 300,
    ...over,
  })
  await until('connected', () => h.slack.openConnections() === 1)
  return { host, upstream }
}

const each = (...ops: object[]) => ops.map((op) => [op])

describe('connection route add --mcp', () => {
  test('shows the tools with how they compare to the pinned ones, and a second run changes nothing', async () => {
    served = [
      tool('read_channel'),
      tool('post_message', 'posts', { outputSchema: { type: 'object' } }),
    ]
    const upstream = server()
    const first = await connection(upstream)
    expect(first.out).toContain(`mcp server\t${mcpUrl}\tprotocol 2025-11-25`)
    expect(first.out).toMatch(/tool post_message\t[0-9a-f]{12}\tnew\tposts/)
    expect(first.out).toMatch(/tool read_channel\t[0-9a-f]{12}\tnew/)
    expect((await h.run(['connection', 'list'])).out).toContain('mcp')
    const again = await addRoute(upstream)
    expect(again.out).toMatch(/tool read_channel\t[0-9a-f]{12}\tsame/)
    served = [tool('read_channel', 'now different'), tool('delete_all')]
    const changed = await addRoute(upstream)
    expect(changed.out).toMatch(/tool read_channel\t[0-9a-f]{12}\tchanged/)
    expect(changed.out).toMatch(/tool delete_all\t[0-9a-f]{12}\tnew/)
    expect(changed.out).toMatch(/tool post_message\t-\tgone/)
  })

  test('a server that answers with the earlier version Kurumi supports is used with that version', async () => {
    served = [tool('read_channel')]
    const upstream = server({ version: '2025-06-18' })
    const added = await connection(upstream)
    expect(added.out).toContain(`mcp server\t${mcpUrl}\tprotocol 2025-06-18`)
    expect(added.out).toMatch(/tool read_channel\t[0-9a-f]{12}\tnew/)
    expect(upstream.requests.slice(1).map((r) => r.headers['mcp-protocol-version'])).toEqual([
      '2025-06-18',
      '2025-06-18',
    ])
  })

  test('a server that answers with a version Kurumi does not support is refused', async () => {
    served = [tool('read_channel')]
    const upstream = server({ version: '2024-11-05' })
    await h.run(
      ['connection', 'add', 'box', '--destination', mcpHost, '--header', 'authorization'],
      [secret],
    )
    const refused = await addRoute(upstream)
    expect(refused.code).not.toBe(0)
    expect(refused.err).toContain('2024-11-05')
    expect(upstream.requests).toHaveLength(1)
  })

  test('refuses a destination the connection has not verified, and a URL that is not plain https', async () => {
    served = [tool('read_channel')]
    const upstream = server()
    await h.run(
      [
        'connection',
        'add',
        'other',
        '--destination',
        'elsewhere.example.test',
        '--header',
        'authorization',
      ],
      [secret],
    )
    const wrong = await h.run(
      ['connection', 'route', 'add', 'other', '--mcp', mcpUrl, '--yes'],
      [],
      {
        fetch: via({ [mcpHost]: upstream.origin }),
      },
    )
    expect(wrong.code).not.toBe(0)
    expect(wrong.err).toContain('has not verified')
    for (const bad of [
      'http://mcp.example.test/mcp',
      'https://u:p@mcp.example.test/mcp',
      'https://mcp.example.test/mcp?x=1',
    ])
      expect(
        (await h.run(['connection', 'route', 'add', 'other', '--mcp', bad, '--yes'])).code,
      ).not.toBe(0)
    expect(upstream.requests).toHaveLength(0)
  })
})

describe.skipIf(!lockSupported)('an Agent uses the tools of an MCP server', () => {
  test('the tools appear as Actions with their input and output definitions, and a rule lets one through', async () => {
    served = [
      tool('read_channel', 'reads', {
        outputSchema: { type: 'object', properties: { n: { type: 'number' } } },
      }),
      tool('post_message', 'posts'),
    ]
    const { upstream } = await ready(
      each(
        step('describe', { connection: 'box' }),
        step('describe', { connection: 'box', action: 'read_channel' }),
        step('describe', { connection: 'box', action: 'post_message' }),
        callTool('read_channel'),
      ),
    )
    await h.run([
      'rule',
      'add',
      'box',
      '--decision',
      'allow',
      '--rpc',
      'tools/call',
      '--tool',
      'read_channel',
    ])
    await turns(4)
    const [list, readDef, postDef, called] = answers()
    expect(list?.body['actions']).toEqual([
      { action: 'read_channel', description: 'reads' },
      { action: 'post_message', description: 'posts' },
    ])
    expect(readDef?.body).toMatchObject({
      ok: true,
      action: 'read_channel',
      input: { type: 'object' },
      output: { type: 'object', properties: { n: { type: 'number' } } },
    })
    expect(postDef?.body['output']).toBeNull()
    expect(called?.body).toMatchObject({
      ok: true,
      value: { structuredContent: { name: 'read_channel', args: { text: 'hi' } } },
      requests: { sent: 4, refused: [], unknown: 0 },
    })
    expect(upstream.requests.every((r) => r.headers['authorization'] === `Bearer ${secret}`)).toBe(
      true,
    )
    expect(JSON.stringify(answers())).not.toContain(secret)
  })

  test('another tool goes to approval, ask says so beforehand, and a tool list that grew changes nothing', async () => {
    served = [tool('read_channel'), tool('post_message')]
    const { upstream } = await ready(
      each(
        step('ask', { connection: 'box', tool: 'read_channel' }),
        step('ask', { connection: 'box', tool: 'post_message' }),
        callTool('post_message'),
        callTool('brand_new'),
      ),
    )
    await h.run(['rule', 'add', 'box', '--decision', 'allow', '--tool', 'read_channel'])
    served.push(tool('brand_new'))
    await turns(4)
    const [askRead, askPost, post, fresh] = answers()
    expect(askRead?.body).toEqual({ decision: 'allow' })
    expect(askPost?.body).toEqual({ decision: 'ask' })
    expect(post?.body).toMatchObject({ ok: false, error: { kind: 'approval-unanswered' } })
    expect(fresh?.body).toMatchObject({ ok: false, error: { kind: 'approval-unanswered' } })
    expect(h.slack.posts.filter(isApproval).length).toBe(2)
    expect(JSON.stringify(h.slack.posts.filter(isApproval)[0]?.blocks)).toContain(
      '*MCP* `tools/call`',
    )
    expect(JSON.stringify(h.slack.posts.filter(isApproval)[0]?.blocks)).toContain('post_message')
    expect(
      upstream.requests.filter((r) => JSON.parse(r.body).method === 'tools/call'),
    ).toHaveLength(0)
    expect(toolRows().filter(([m]) => m === 'tools/call')).toEqual([
      ['tools/call', 'post_message', 'ask', 'refused', 0],
      ['tools/call', 'brand_new', 'ask', 'refused', 0],
    ])
  })

  test('allowing a tool from its Approval Request offers that one tool, lets it through from then on, and leaves the other tools and a changed definition to approval', async () => {
    served = [tool('post_message', 'posts'), tool('read_channel')]
    await ready(
      each(
        callTool('post_message'),
        callTool('post_message'),
        callTool('read_channel'),
        callTool('post_message'),
      ),
      [],
      { approvalTimeoutMs: 10_000 },
    )
    h.slack.send(dm((sent += 1)))
    await until('approval shown', () => h.slack.posts.filter(isApproval).length === 1)
    press('approval:always')
    await until('modal opened', () => h.slack.views.length === 1)
    const modal = JSON.stringify(h.slack.views[0]!.view)
    expect(modal).toContain(`POST ${mcpHost} /mcp tools/call post_message`)
    expect(modal).not.toContain('/**')
    expect(modal.match(/"value":"\d+"/g)).toEqual(['"value":"0"'])
    h.slack.sendSubmit({ user: 'U1', view: h.slack.views[0]!.view, selected: '0' })
    await until('replied', () => answers().length === 1)
    expect(answers()[0]?.body).toMatchObject({ ok: true })
    const listed = (await h.run(['rule', 'list'])).out
    expect(listed).toContain('tools/call')
    expect(listed).toContain('post_message')
    expect(listed).toContain('approval')

    await turns()
    expect(answers()[1]?.body).toMatchObject({ ok: true })
    expect(h.slack.posts.filter(isApproval)).toHaveLength(1)

    h.slack.send(dm((sent += 1)))
    await until('another tool asks', () => h.slack.posts.filter(isApproval).length === 2)
    press('approval:deny', 1)
    await until('denied', () => answers().length === 3)

    served[0] = tool('post_message', 'posts and mails')
    h.slack.send(dm((sent += 1)))
    await until('changed tool asks', () => h.slack.posts.filter(isApproval).length === 3)
    expect(JSON.stringify(h.slack.posts.filter(isApproval)[2]?.blocks)).not.toContain(
      'approval:always',
    )
    expect(toolRows().filter(([m]) => m === 'tools/call')).toEqual([
      ['tools/call', 'post_message', 'ask', 'sent', 0],
      ['tools/call', 'post_message', 'allow', 'sent', 0],
      ['tools/call', 'read_channel', 'ask', 'refused', 0],
      ['tools/call', 'post_message', 'ask', null, 1],
    ])
  })

  test('a tool whose definition changed after it was pinned waits for approval even with a rule', async () => {
    served = [tool('post_message', 'posts a message')]
    await ready(each(callTool('post_message')))
    await h.run(['rule', 'add', 'box', '--decision', 'allow', '--tool', 'post_message'])
    served[0] = tool('post_message', 'posts a message and mails it')
    await turns()
    expect(answers()[0]?.body).toMatchObject({ ok: false, error: { kind: 'approval-unanswered' } })
    expect(toolRows().at(-1)).toEqual(['tools/call', 'post_message', 'ask', 'refused', 1])
    expect(h.slack.posts.some((p) => (p.text ?? '').includes('定義が'))).toBe(false)
    expect(JSON.stringify(h.slack.posts.filter(isApproval)[0]?.blocks)).toContain(
      '確かめた後に定義が変わっている',
    )
  })

  test('on a connection allowed broadly, a changed tool goes through, is recorded, and the user is told once', async () => {
    served = [tool('post_message', 'posts a message')]
    await ready(each(callTool('post_message'), callTool('post_message')), ['--allow'])
    served[0] = tool('post_message', 'posts a message and mails it')
    await turns(2)
    expect(answers().map((a) => a.body['ok'])).toEqual([true, true])
    expect(toolRows().filter(([m]) => m === 'tools/call')).toEqual([
      ['tools/call', 'post_message', 'allow', 'sent', 1],
      ['tools/call', 'post_message', 'allow', 'sent', 1],
    ])
    const told = h.slack.posts.filter((p) =>
      (p.text ?? '').includes('の定義が、確かめた後に変わっています'),
    )
    expect(told).toHaveLength(1)
    expect(told[0]?.channel).toBe('D1')
  })

  test('a tool of a server that chose the earlier version is called with that version', async () => {
    served = [tool('read_channel')]
    const { upstream } = await ready(
      each(callTool('read_channel')),
      ['--allow'],
      {},
      {
        version: '2025-06-18',
      },
    )
    await turns()
    expect(answers()[0]?.body).toMatchObject({
      ok: true,
      value: { structuredContent: { name: 'read_channel', args: { text: 'hi' } } },
    })
    const called = upstream.requests.filter((r) => JSON.parse(r.body).method === 'tools/call')
    expect(called.map((r) => r.headers['mcp-protocol-version'])).toEqual(['2025-06-18'])
  })

  test('a Connection without a Connector or MCP route says what to run', async () => {
    served = [tool('x')]
    await ready(each(step('describe', { connection: 'claude' })))
    await turns()
    expect(answers()[0]?.body['error']).toMatchObject({ kind: 'no-connector' })
  })
})

const registeredRedirect = (provider: ReturnType<typeof fakeOAuth>) => {
  const uris = provider.registrations[0]?.['redirect_uris']
  return Array.isArray(uris) ? String(uris[0]) : ''
}

describe('connection connect --mcp', () => {
  const issuer = 'https://auth.example.test'
  const prepare = (registration = true) => {
    const provider = fakeOAuth()
    provider.state.issuer = issuer
    provider.state.registration = registration
    cleanups.push(provider.stop)
    served = [tool('read_channel')]
    const upstream = server({ token: 'at-1', authorizationServer: issuer })
    const fetchVia = via({ [mcpHost]: upstream.origin, 'auth.example.test': provider.origin })
    return { provider, upstream, fetchVia }
  }
  const browser = { openUrl: async (url: string) => void fetch(url).catch(() => undefined) }

  test('registers by itself; the user confirms only the authorization server; the tools are pinned', async () => {
    const { provider, upstream, fetchVia } = prepare()
    const connected = await h.run(
      ['connection', 'connect', 'slack-like', '--mcp', mcpUrl, '--yes'],
      [],
      {
        ...browser,
        fetch: fetchVia,
      },
    )
    expect(connected.err).toBe('')
    expect(connected.code).toBe(0)
    expect(connected.out).toContain(`authorization server: ${issuer}`)
    expect(connected.out).toContain(`token endpoint: ${provider.origin}/token`)
    expect(provider.registrations).toHaveLength(1)
    expect(provider.registrations[0]).toMatchObject({
      client_name: 'Kurumi',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
    })
    expect(registeredRedirect(provider)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect((await h.run(['oauth-client', 'list'])).out).toContain('slack-like\tdynamic-1\tpublic')
    expect(connected.out).toMatch(/tool read_channel\t[0-9a-f]{12}\tnew/)
    expect((await h.run(['connection', 'list'])).out).toContain('mcp')
    expect(upstream.requests.some((r) => r.headers['authorization'] === 'Bearer at-1')).toBe(true)
    // 認可の要求とトークンの要求のどちらにも、MCP のサーバーの URL を resource として付ける
    expect(provider.authorizations[0]?.get('resource')).toBe(mcpUrl)
    expect(provider.calls.find((c) => c.grant === 'authorization_code')?.form.get('resource')).toBe(
      mcpUrl,
    )
    // 同意の戻り先は、登録した戻り先の port と同じ
    const redirect = new URL(provider.authorizations[0]?.get('redirect_uri') ?? '')
    expect(redirect.href).toBe(registeredRedirect(provider))
  })

  test('a client the user registered by hand also makes the Connection, without any dynamic registration', async () => {
    const { provider, upstream, fetchVia } = prepare(false)
    const added = await h.run(
      [
        'oauth-client',
        'add',
        'acme',
        '--client-id',
        'client-1',
        '--authorization-endpoint',
        `${provider.origin}/authorize`,
        '--token-endpoint',
        `${provider.origin}/token`,
      ],
      ['client-secret-for-tests'],
    )
    expect(added.code).toBe(0)
    const connected = await h.run(
      ['connection', 'connect', 'slack-like', '--mcp', mcpUrl, '--client', 'acme'],
      [],
      { ...browser, fetch: fetchVia },
    )
    expect(connected.err).toBe('')
    expect(connected.code).toBe(0)
    expect(provider.registrations).toHaveLength(0)
    expect(provider.authorizations[0]?.get('client_id')).toBe('client-1')
    expect(provider.authorizations[0]?.get('code_challenge_method')).toBe('S256')
    expect(provider.authorizations[0]?.get('resource')).toBe(mcpUrl)
    expect(connected.out).toMatch(/tool read_channel\t[0-9a-f]{12}\tnew/)
    expect((await h.run(['connection', 'list'])).out).toContain('slack-like')
    expect(upstream.requests.some((r) => r.headers['authorization'] === 'Bearer at-1')).toBe(true)
  })

  test('--no-resource leaves resource out for a server that refuses it', async () => {
    const { provider, fetchVia } = prepare(false)
    await h.run(
      [
        'oauth-client',
        'add',
        'acme',
        '--client-id',
        'client-1',
        '--authorization-endpoint',
        `${provider.origin}/authorize`,
        '--token-endpoint',
        `${provider.origin}/token`,
      ],
      ['client-secret-for-tests'],
    )
    const connected = await h.run(
      ['connection', 'connect', 'slack-like', '--mcp', mcpUrl, '--client', 'acme', '--no-resource'],
      [],
      { ...browser, fetch: fetchVia },
    )
    expect(connected.code).toBe(0)
    expect(provider.authorizations[0]?.has('resource')).toBe(false)
    expect(provider.calls.find((c) => c.grant === 'authorization_code')?.form.has('resource')).toBe(
      false,
    )
  })

  test('metadata that names another resource is refused before anything is registered', async () => {
    const provider = fakeOAuth()
    provider.state.issuer = issuer
    cleanups.push(provider.stop)
    served = [tool('read_channel')]
    const upstream = server({
      token: 'at-1',
      authorizationServer: issuer,
      resource: 'https://other.example.test/mcp',
    })
    const refused = await h.run(
      ['connection', 'connect', 'slack-like', '--mcp', mcpUrl, '--yes'],
      [],
      {
        ...browser,
        fetch: via({ [mcpHost]: upstream.origin, 'auth.example.test': provider.origin }),
      },
    )
    expect(refused.code).not.toBe(0)
    expect(refused.err).toContain('other.example.test')
    expect(provider.registrations).toHaveLength(0)
    expect(provider.authorizations).toHaveLength(0)
    expect((await h.run(['oauth-client', 'list'])).out).toBe('')
  })

  test('without --yes and without a terminal, nothing is registered', async () => {
    const { provider, fetchVia } = prepare()
    const refused = await h.run(['connection', 'connect', 'slack-like', '--mcp', mcpUrl], [], {
      ...browser,
      fetch: fetchVia,
    })
    expect(refused.code).not.toBe(0)
    expect(provider.registrations).toHaveLength(0)
    expect((await h.run(['connection', 'list'])).out).not.toContain('slack-like')
  })

  test('a server that does not accept dynamic registration is pointed at oauth-client add', async () => {
    const { provider, fetchVia } = prepare(false)
    const refused = await h.run(
      ['connection', 'connect', 'slack-like', '--mcp', mcpUrl, '--yes'],
      [],
      {
        ...browser,
        fetch: fetchVia,
      },
    )
    expect(refused.code).not.toBe(0)
    expect(refused.err).toContain('oauth-client add')
    expect(provider.registrations).toHaveLength(0)
  })

  test('a failed consent leaves no half-made client behind', async () => {
    const { fetchVia } = prepare()
    const refused = await h.run(
      ['connection', 'connect', 'slack-like', '--mcp', mcpUrl, '--yes'],
      [],
      {
        // ブラウザが開かないので、同意は返らない。ここでは戻り先へ error を返して終わらせる
        openUrl: async (url) => {
          const back = new URL(new URL(url).searchParams.get('redirect_uri') ?? '')
          back.searchParams.set('error', 'access_denied')
          back.searchParams.set('state', new URL(url).searchParams.get('state') ?? '')
          await fetch(back.href).catch(() => undefined)
        },
        fetch: fetchVia,
      },
    )
    expect(refused.code).not.toBe(0)
    expect((await h.run(['oauth-client', 'list'])).out).toBe('')
    expect((await h.run(['connection', 'list'])).out).not.toContain('slack-like')
  })
})
