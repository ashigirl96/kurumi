import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import type { Script } from '@kurumi/agent-runtime/testing/fake-connector'
import { fakeUpstream } from '@kurumi/credential-gateway/testing'

import { harness, tokens } from './cli-harness.ts'
import { lockSupported } from './lock.ts'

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
  targets: { api: { baseUrl: `https://${destination}/`, methods: ['GET', 'POST'], headers: [] } },
}

const setup = async () => {
  await h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  h.slack.identity.teamId = 'T1'
  h.slack.identity.botId = 'B1'
  await h.run(
    ['connection', 'add', 'app-a', '--from', 'slack-app', '--yes'],
    [tokens.app, tokens.bot],
  )
  await h.run(['instance', 'create', 'dev'])
  for (const agent of ['kurumi', 'other'])
    await h.run([
      'agent',
      'set',
      'dev',
      '--agent',
      agent,
      '--model',
      'opus',
      '--git-name',
      'Kurumi',
      '--git-email',
      'k@example.com',
      '--slack-app',
      'app-a',
    ])
  await h.run(['assignment', 'add', 'dev', 'claude', '--agent', 'kurumi', '--cli', '--allow'])
  await h.run(['instance', 'set', 'dev', '--slack-user', 'U1'])
}

const connection = async (name: string, value: string) => {
  await h.run(
    ['connection', 'add', name, '--destination', destination, '--header', 'authorization'],
    [value],
  )
  const added = await h.run(
    ['connection', 'route', 'add', name, '--connector', 'github', '--yes'],
    [],
    { declareConnector: async () => declaration },
  )
  expect(added.code).toBe(0)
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

const until = async (what: string, condition: () => boolean) => {
  const deadline = Date.now() + 10_000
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

const get = (path: string) => ({ target: 'api', method: 'GET', path, headers: {} })
const script = (request?: unknown): Script => ({
  actions: {
    'github.repository.get': [
      ...(request ? [{ kind: 'request' as const, request }] : []),
      { kind: 'return' as const, value: { full_name: 'o/r' } },
    ],
    'files.shout': [{ kind: 'shout-file' as const }],
  },
})

const gatewayRows = () => {
  const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>('select * from gateway_requests order by id').all()
  } finally {
    db.close()
  }
}

// 承認依頼の DM（ボタンを持つ投稿）は、Agent に見えた答えではない
const isApproval = (p: { blocks?: readonly { type: string }[] | undefined }) =>
  p.blocks?.some((b) => b.type === 'actions') === true
const answers = () =>
  h.slack.posts
    .filter((p) => !isApproval(p))
    .map((p) => {
      const text = p.text ?? ''
      const i = text.indexOf(' ')
      // 承認を待った呼び出しの答えは、先に状態の行が付く。最後の行が結果
      const body: Record<string, any> = JSON.parse(
        text
          .slice(i + 1)
          .trimEnd()
          .split('\n')
          .at(-1)!,
      )
      return { status: Number(text.slice(0, i)), body }
    })

// fake の Agent は、Turn の最後の発言だけを返すので、1 つの操作を 1 つの Turn にする
const turns = async (n = 1) => {
  for (let i = 0; i < n; i++) {
    const before = h.slack.posts.length
    h.slack.send(dm((sent += 1)))
    await until(`reply ${sent}`, () => h.slack.posts.length === before + 1)
  }
}
const each = (...ops: object[]) => ops.map((op) => [op])

const ready = async (steps: object[][], request?: unknown, assign = ['--allow']) => {
  await setup()
  await connection('inbox', secret)
  await connection('private', 'made-up-private-credential')
  await h.run(['assignment', 'add', 'dev', 'inbox', '--agent', 'kurumi', ...assign])
  await h.run(['assignment', 'add', 'dev', 'private', '--agent', 'other', '--allow'])
  const upstream = fakeUpstream()
  const host = serveHost({
    steps,
    upstreams: { [`${destination}:443`]: upstream.origin },
    connectorScript: script(request),
  })
  await until('connected', () => h.slack.openConnections() === 1)
  return { host, upstream }
}

describe.skipIf(!lockSupported)('an Agent finds Actions and asks before it sends', () => {
  test('list shows only the Agent’s own Assignments, and no Credential', async () => {
    const { host, upstream } = await ready(each(step('list', {})))
    await turns()
    const [a] = answers()
    expect(a?.body['connections']).toEqual([
      expect.objectContaining({ name: 'claude', routes: ['cli'] }),
      {
        name: 'inbox',
        service: destination,
        state: 'usable',
        routes: ['cli', 'connector'],
        destinations: [`${destination}:443`],
      },
    ])
    host.kill()
    upstream.stop()
    const text = JSON.stringify(a)
    for (const hidden of ['private', 'made-up-private-credential', secret, 'authorization'])
      expect(text).not.toContain(hidden)
  })

  test('describe gives the Actions and the input definition of one, and says when the Action is unknown', async () => {
    const { host, upstream } = await ready(
      each(
        step('describe', { connection: 'inbox' }),
        step('describe', { connection: 'inbox', action: 'github.repository.get' }),
        step('describe', { connection: 'inbox', action: 'github.nothing' }),
      ),
    )
    await turns(3)
    const [list, one, none] = answers()
    expect(list?.body['actions'].map((x: { action: string }) => x.action)).toEqual([
      'github.repository.get',
      'files.shout',
    ])
    expect(one?.body).toMatchObject({
      ok: true,
      action: 'github.repository.get',
      input: {},
      output: null,
    })
    expect(none?.body).toMatchObject({ ok: false, error: { kind: 'unknown-action' } })
    host.kill()
    upstream.stop()
  })

  test('a Connection that is not assigned to this Agent is refused with the command that assigns it, whoever else has it', async () => {
    const { host, upstream } = await ready(
      each(step('describe', { connection: 'private' }), step('describe', { connection: 'ghost' })),
    )
    await turns(2)
    const [a, b] = answers().map((x) => x.body['error'])
    expect(a.kind).toBe('unassigned')
    expect(a.message).toContain('kurumi assignment add')
    expect(a.message).toContain('private --agent kurumi')
    expect(a.message.replaceAll('private', 'X')).toBe(b.message.replaceAll('ghost', 'X'))
    host.kill()
    upstream.stop()
  })

  test('the name of an Action alone is not answered', async () => {
    const { host, upstream } = await ready(
      each(step('ask', { connection: 'inbox', action: 'github.repository.get' })),
    )
    await turns()
    expect(answers()[0]?.body).toMatchObject({ decision: 'requires-request-shape' })
    host.kill()
    upstream.stop()
    expect(gatewayRows()).toEqual([])
  })

  const cases: readonly (readonly [string, string[], string | undefined, string])[] = [
    ['allow by the default decision', ['--allow'], undefined, 'allow'],
    ['ask by the default decision', [], undefined, 'ask'],
    ['deny by a Rule', ['--allow'], 'deny', 'deny'],
  ]
  for (const [name, assign, rule, decision] of cases)
    test(`the decision asked without sending is the decision the request gets: ${name}`, async () => {
      const { host, upstream } = await ready(
        each(
          step('ask', { connection: 'inbox', method: 'GET', path: '/repos/o/r?q=1' }),
          step('call', {
            connection: 'inbox',
            action: 'github.repository.get',
            input: { owner: 'o', repo: 'r' },
          }),
        ),
        get('repos/o/r?q=1'),
        assign,
      )
      if (rule)
        await h.run([
          'rule',
          'add',
          'dev',
          'inbox',
          '--agent',
          'kurumi',
          '--decision',
          rule,
          '--method',
          'GET',
          '--path',
          '/repos/**',
        ])
      if (decision === 'ask') {
        // 尋ねる決定の要求は、利用者の答えを待つ。断って閉じる
        await turns(1)
        h.slack.send(dm((sent += 1)))
        await until('approval shown', () => h.slack.posts.some(isApproval))
        const post = h.slack.posts.find(isApproval)!
        h.slack.sendAction({
          user: 'U1',
          actionId: 'approval:deny',
          value: /"value":"([0-9a-f-]{36})"/.exec(JSON.stringify(post.blocks))![1]!,
          channel: post.channel,
          messageTs: post.ts,
        })
        await until('call answered', () => answers().length === 2)
      } else await turns(2)
      const [asked] = answers()
      expect(asked?.body['decision']).toBe(decision)
      host.kill()
      upstream.stop()
      const rows = gatewayRows()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.['decision']).toBe(decision)
      expect(rows[0]?.['outcome'] === 'sent').toBe(decision === 'allow')
      expect(JSON.stringify(asked)).not.toContain('/repos/**')
    })

  test('a shape the Host would refuse is answered as a refusal with the reason, without a record', async () => {
    const { host, upstream } = await ready(
      each(
        step('ask', { connection: 'inbox', method: 'GET', path: '/repos/o/r', host: 'evil.test' }),
        step('ask', { connection: 'inbox', method: 'DELETE', path: '/repos/o/r' }),
        step('ask', { connection: 'inbox', method: 'GET', path: '/a/../b' }),
      ),
    )
    await turns(3)
    expect(answers().map((a) => [a.body['decision'], a.body['reason'].kind])).toEqual([
      ['deny', 'destination'],
      ['deny', 'destination'],
      ['deny', 'malformed'],
    ])
    host.kill()
    upstream.stop()
    expect(gatewayRows()).toEqual([])
  })

  test('a file is passed by its content, and the file the Action wrote comes back', async () => {
    const { host, upstream } = await ready(
      each(
        step('call', {
          connection: 'inbox',
          action: 'files.shout',
          input: { src: { $file: 'a.txt' } },
          files: [
            {
              name: 'a.txt',
              mediaType: 'text/plain',
              base64: Buffer.from('hello').toString('base64'),
            },
          ],
        }),
        step('call', {
          connection: 'inbox',
          action: 'files.shout',
          input: { src: { $file: 'missing.txt' } },
        }),
      ),
    )
    await turns(2)
    const [done, missing] = answers()
    expect(done?.body['files']).toEqual([
      {
        name: 'out.txt',
        mediaType: 'application/octet-stream',
        base64: Buffer.from('HELLO').toString('base64'),
      },
    ])
    expect(JSON.stringify(done?.body['value'])).not.toContain('hello')
    expect(missing?.body).toMatchObject({ ok: false, error: { kind: 'action-failed' } })
    host.kill()
    upstream.stop()
  })
})
