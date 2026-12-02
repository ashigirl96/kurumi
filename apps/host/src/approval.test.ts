import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'

import type { Script } from '@kurumi/agent-runtime/testing/fake-connector'
import { fakeUpstream } from '@kurumi/credential-gateway/testing'

import { harness, tokens } from './cli-harness.ts'
import { lockSupported } from './lock.ts'

// 全部の試験を並べて流すと、Host の起動と Slack の往復が 5 秒を超えることがある。
setDefaultTimeout(30_000)

let h: ReturnType<typeof harness>
const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = []
let sent = 0
beforeEach(() => {
  h = harness()
  sent = 0
})
afterEach(() => {
  for (const c of children.splice(0)) c.kill()
  h.cleanup()
})

const serveFixture = join(import.meta.dir, 'fixtures/serve-host.ts')
const secret = 'made-up-credential-value-for-tests'
const destination = 'api.example.test'

const declaration = {
  connector: 'github',
  auth: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
  targets: {
    api: { baseUrl: `https://${destination}/`, methods: ['GET', 'POST'], headers: [] },
  },
}

const until = async (what: string, condition: () => boolean) => {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(20)
  }
}

const setup = async () => {
  await h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  await h.run(['connection', 'add', 'gh', '--from', 'github', '--yes'], [tokens.github])
  h.slack.identity.teamId = 'T1'
  h.slack.identity.botId = 'B1'
  await h.run(
    ['connection', 'add', 'app-a', '--from', 'slack-app', '--yes'],
    [tokens.app, tokens.bot],
  )
  await h.run(['instance', 'create', 'dev'])
  await h.run(['agent', 'set', 'dev', '--agent', 'kurumi', '--model', 'opus'])
  await h.run(['agent', 'set', 'dev', '--git-name', 'Kurumi', '--git-email', 'k@example.com'])
  await h.run(['agent', 'set', 'dev', '--slack-app', 'app-a'])
  for (const name of ['claude', 'gh'])
    await h.run(['assignment', 'add', 'dev', name, '--agent', 'kurumi', '--cli', '--allow'])
  await h.run(['instance', 'set', 'dev', '--slack-user', 'U1'])
  await h.run(
    ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
    [secret],
  )
  const added = await h.run(
    ['connection', 'route', 'add', 'inbox', '--connector', 'github', '--yes'],
    [],
    { declareConnector: async () => declaration },
  )
  expect(added.code).toBe(0)
  // --allow を付けないので、Default Decision は ask
  expect((await h.run(['assignment', 'add', 'dev', 'inbox'])).code).toBe(0)
}

const serveHost = (extra: object) => {
  const child = Bun.spawn(
    [
      'bun',
      serveFixture,
      JSON.stringify({ origin: h.origin, places: h.places, homePath: h.home }),
      'dev',
      h.slack.apiBase,
      'reply',
      JSON.stringify(extra),
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  children.push(child)
  return child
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
const mention = (n: number) => ({
  type: 'events_api',
  envelope_id: `e${n}`,
  payload: {
    event: {
      type: 'message',
      channel: 'C1',
      channel_type: 'channel',
      ts: `${n}.1`,
      text: `<@${h.slack.identity.botUserId}> 手伝って`,
      user: 'U1',
    },
  },
})

const callStep = {
  kind: 'http' as const,
  url: 'http://kurumi.invalid/v1/call',
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    connection: 'inbox',
    action: 'github.repository.get',
    input: { owner: 'o', repo: 'r' },
  }),
  say: true,
}

const request = (over: object = {}) => ({
  target: 'api',
  method: 'POST',
  path: 'repos/o/r/issues?secret=hunter2',
  headers: { 'Content-Type': 'application/json' },
  body64: Buffer.from('{"title":"hello"}').toString('base64'),
  ...over,
})
const script = (r: unknown): Script => ({
  actions: {
    'github.repository.get': [
      { kind: 'request', request: r },
      { kind: 'return', value: { ok: true } },
    ],
  },
})

const isApproval = (p: { blocks?: readonly { type: string }[] | undefined }) =>
  p.blocks?.some((b) => b.type === 'actions') === true
const approvalPosts = () => h.slack.posts.filter(isApproval)
/** Agent に見えた答え。最後の行が結果で、承認を待ったときは先に状態の行が来る */
const replies = () =>
  h.slack.posts
    .filter((p) => !isApproval(p) && p.text.startsWith('200 '))
    .map((p) => p.text.slice(4).trimEnd().split('\n'))
const finalReply = (i = 0): Record<string, any> => JSON.parse(replies()[i]!.at(-1)!)

const press = (
  actionId: 'approval:approve' | 'approval:deny' | 'approval:view',
  over: Partial<Parameters<typeof h.slack.sendAction>[0]> = {},
) => {
  const post = approvalPosts()[0]!
  const blocks = JSON.stringify(post.blocks)
  const id = /"value":"([0-9a-f-]{36})"/.exec(blocks)![1]!
  h.slack.sendAction({
    user: 'U1',
    actionId,
    value: id,
    channel: post.channel,
    messageTs: post.ts,
    ...over,
  })
}

const gatewayRows = () => {
  const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>('select * from gateway_requests order by id').all()
  } finally {
    db.close()
  }
}

const ready = async (extra: object) => {
  await setup()
  const host = serveHost(extra)
  await until('connected', () => h.slack.openConnections() === 1)
  return host
}

const turn = (message: (n: number) => Record<string, unknown> = dm) =>
  h.slack.send(message((sent += 1)))

const rowText = (r: unknown) => JSON.stringify(r)

describe.skipIf(!lockSupported)('an Approval Request in the user DM', () => {
  test('is held with a summary and buttons, and an approval sends the same request once with the credential', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request()),
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    expect(upstream.requests).toHaveLength(0)
    const text = JSON.stringify(approvalPosts()[0]!.blocks)
    expect(approvalPosts()[0]!.channel).toBe('D1')
    expect(text).toContain('今回だけ許す')
    expect(text).toContain('/…/…/…/…')
    expect(text).toContain('クエリ* 1 個')
    expect(text).toContain('content-type')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('hello')
    expect(text).not.toContain(secret)
    expect(text).not.toContain('authorization')

    press('approval:approve')
    await until('replied', () => replies().length === 1)
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]).toMatchObject({
      method: 'POST',
      path: '/repos/o/r/issues',
      query: '?secret=hunter2',
      body: '{"title":"hello"}',
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(replies()[0]![0]).toContain('"state":"waiting"')
    expect(finalReply()).toMatchObject({ ok: true, requests: { sent: 1 } })
    expect(h.slack.acks.at(-1)).toEqual({ envelope_id: 'act-1' })
    expect(h.slack.updates.at(-1)?.text).toContain('今回だけ許しました')
    host.kill()
    upstream.stop()
    const [row] = gatewayRows().filter((r) => r['route'] === 'connector')
    expect(row).toMatchObject({
      decision: 'ask',
      approval: 'approved',
      answered_by: 'U1',
      outcome: 'sent',
    })
    expect(row?.['answered_at']).toBeNumber()
    expect(row?.['send_started_at']).toBeNumber()
    for (const everything of [
      rowText(gatewayRows()),
      rowText(h.slack.posts),
      rowText(h.slack.updates),
      rowText(h.slack.views),
      await new Response(host.stdout).text(),
      await new Response(host.stderr).text(),
    ])
      expect(everything).not.toContain(secret)
  })

  test('keeps writing a waiting line while it waits, and the last line is still the result', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request()),
      heartbeatMs: 50,
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    await Bun.sleep(400)
    press('approval:approve')
    await until('replied', () => replies().length === 1)
    const lines = replies()[0]!
    expect(lines.length).toBeGreaterThan(4)
    for (const l of lines.slice(0, -1)) expect(JSON.parse(l)).toMatchObject({ state: 'waiting' })
    expect(finalReply()).toMatchObject({ ok: true })
    host.kill()
    upstream.stop()
  })

  test('a denial reaches nothing, and the Agent is told it was denied', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request()),
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    press('approval:deny')
    await until('replied', () => replies().length === 1)
    expect(upstream.requests).toHaveLength(0)
    expect(finalReply().error.kind).toBe('approval-denied')
    expect(h.slack.updates.at(-1)?.text).toContain('断りました')
    host.kill()
    upstream.stop()
    expect(
      gatewayRows().map((r) => [r['approval'], r['answered_by'], r['outcome'], r['refusal']]),
    ).toEqual([['denied', 'U1', 'refused', 'approval-denied']])
  })

  test('a press by someone else, or on another message, is not accepted and the request stays held', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request()),
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    press('approval:approve', { user: 'U9' })
    press('approval:view', { user: 'U9' })
    press('approval:approve', { messageTs: '1.1' })
    press('approval:approve', { channel: 'D9' })
    await until(
      'all acked',
      () => h.slack.acks.filter((a) => a.envelope_id.startsWith('act-')).length === 4,
    )
    await Bun.sleep(200)
    expect(upstream.requests).toHaveLength(0)
    expect(replies()).toHaveLength(0)
    expect(h.slack.views).toHaveLength(0)
    press('approval:approve')
    await until('replied', () => replies().length === 1)
    expect(upstream.requests).toHaveLength(1)
    host.kill()
    upstream.stop()
  })

  test('the modal shows the whole path and body, and says what it leaves out', async () => {
    const upstream = fakeUpstream()
    const big = 'a'.repeat(30_000)
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request({ body64: Buffer.from(big).toString('base64') })),
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    press('approval:view')
    await until('modal opened', () => h.slack.views.length === 1)
    const modal = JSON.stringify(h.slack.views[0]!.view)
    expect(h.slack.views[0]!.trigger_id).toBe('trigger-1')
    expect(modal).toContain('/repos/o/r/issues?secret=hunter2')
    expect(modal).toContain('aaaa')
    expect(modal).toContain('30000 bytes')
    expect(modal).toContain('この画面に出していない部分を含めて承認')
    expect(modal).not.toContain(secret)
    expect(modal).not.toContain('"authorization"')
    expect(h.slack.posts.some((p) => JSON.stringify(p).includes('hunter2'))).toBe(false)
    press('approval:approve')
    await until('replied', () => replies().length === 1)
    expect(upstream.requests[0]?.body).toHaveLength(30_000)
    host.kill()
    upstream.stop()
  })

  test('a binary body is not shown, only its size and digest, and the whole of it is sent', async () => {
    const upstream = fakeUpstream()
    const bytes = Buffer.alloc(2048, 0xff)
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(
        request({
          headers: { 'Content-Type': 'application/octet-stream' },
          body64: bytes.toString('base64'),
        }),
      ),
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    press('approval:view')
    await until('modal opened', () => h.slack.views.length === 1)
    const modal = JSON.stringify(h.slack.views[0]!.view)
    expect(modal).toContain('2048 bytes')
    expect(modal).toContain(new Bun.CryptoHasher('sha256').update(bytes).digest('hex').slice(0, 12))
    expect(modal).toContain('この画面に出していない部分を含めて承認')
    expect(modal).not.toContain('ÿ')
    press('approval:approve')
    await until('replied', () => replies().length === 1)
    expect(upstream.requests).toHaveLength(1)
    host.kill()
    upstream.stop()
  })

  test('in a channel, only the wait is shown there, and the result replaces it after the answer', async () => {
    const upstream = fakeUpstream()
    await setup()
    await h.run(['access', 'set', 'dev', '--conversation', 'C1', '--access', 'user'])
    const host = serveHost({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request()),
    })
    await until('connected', () => h.slack.openConnections() === 1)
    turn(mention)
    await until('approval shown', () => approvalPosts().length === 1)
    const notice = h.slack.posts.find((p) => p.channel === 'C1')
    expect(notice?.text).toContain('承認を待っています')
    expect(notice?.thread_ts).toBe('1.1')
    expect(JSON.stringify(notice)).not.toMatch(/repos|issues|hello|inbox|api\.example/)
    expect(approvalPosts()[0]!.channel).toBe('D1')
    expect(JSON.stringify(approvalPosts()[0]!.blocks)).toContain('<#C1>')
    press('approval:approve')
    await until('replied', () => replies().length === 1)
    const edited = h.slack.updates.find((u) => u.channel === 'C1' && u.ts === notice?.ts)
    expect(edited?.text).toContain('許しました')
    expect(upstream.requests).toHaveLength(1)
    host.kill()
    upstream.stop()
  })

  test('with no answer in time it is unanswered, and the display is closed as expired', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request()),
      approvalTimeoutMs: 600,
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    await until('replied', () => replies().length === 1)
    expect(finalReply().error.kind).toBe('approval-unanswered')
    expect(upstream.requests).toHaveLength(0)
    expect(h.slack.updates.at(-1)?.text).toContain('期限が切れた')
    press('approval:approve')
    await Bun.sleep(200)
    expect(upstream.requests).toHaveLength(0)
    host.kill()
    upstream.stop()
    expect(gatewayRows().map((r) => [r['approval'], r['refusal']])).toEqual([
      ['unanswered', 'approval-unanswered'],
    ])
  })

  test('stopping the Turn refuses the held request and closes the display', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request()),
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    expect((await h.run(['conversation', 'stop', 'dev', '--conversation', 'D1'])).code).toBe(0)
    await until('display closed', () => h.slack.updates.length === 1)
    expect(h.slack.updates[0]?.text).toContain('Turn が終わった')
    press('approval:approve')
    await Bun.sleep(200)
    expect(upstream.requests).toHaveLength(0)
    host.kill()
    upstream.stop()
    expect(gatewayRows().map((r) => [r['approval'], r['refusal']])).toEqual([
      ['unanswered', 'approval-unanswered'],
    ])
  })

  test('a Rule added while it waits is applied after the approval', async () => {
    const upstream = fakeUpstream()
    const host = await ready({
      steps: [[callStep]],
      upstreams: { [`${destination}:443`]: upstream.origin },
      connectorScript: script(request()),
    })
    turn()
    await until('approval shown', () => approvalPosts().length === 1)
    await h.run('rule add dev inbox --decision deny --method POST --path /repos/**'.split(' '))
    press('approval:approve')
    await until('replied', () => replies().length === 1)
    expect(finalReply().error.kind).toBe('denied')
    expect(upstream.requests).toHaveLength(0)
    host.kill()
    upstream.stop()
  })
})
