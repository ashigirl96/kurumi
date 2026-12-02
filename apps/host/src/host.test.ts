import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { agentImageTag } from '@kurumi/agent-runtime/sandbox'
import { fakeUpstream } from '@kurumi/credential-gateway/testing'

import { breakSchema, harness, schemaBreaks, tokens } from './cli-harness.ts'
import { exitCodes } from './exit-codes.ts'
import { placesOf } from './home.ts'
import { lockSupported, release, tryLock } from './lock.ts'

let h: ReturnType<typeof harness>
const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = []
beforeEach(() => void (h = harness()))
afterEach(() => {
  for (const c of children.splice(0)) c.kill()
  h.cleanup()
})

const fixture = join(import.meta.dir, 'fixtures/start-host.ts')

const register = async (slackApp: string, identity: { teamId: string; botId: string }) => {
  h.slack.identity.teamId = identity.teamId
  h.slack.identity.botId = identity.botId
  expect(
    (await h.run(['credential', 'add', slackApp, '--kind', 'slack'], [tokens.app, tokens.bot]))
      .code,
  ).toBe(0)
}

const addConnections = async (run: typeof h.run = h.run) => {
  await run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  await run(['connection', 'add', 'gh', '--from', 'github', '--yes'], [tokens.github])
}

const assignConnections = async (instance: string, agent: string, run: typeof h.run = h.run) => {
  for (const name of ['claude', 'gh'])
    expect(
      (await run(['assignment', 'add', instance, name, '--agent', agent, '--cli', '--allow'])).code,
    ).toBe(0)
}

const setupBase = async () => {
  await addConnections()
  await register('app-a', { teamId: 'T1', botId: 'B1' })
  await register('app-b', { teamId: 'T1', botId: 'B2' })
}

const createInstance = async (name: string, app = 'app-a') => {
  await h.run(['instance', 'create', name])
  await configureInstance(name, app)
}

const configureAgent = async (instance: string, agent: string, app?: string) => {
  const result = await h.run([
    'agent',
    'set',
    instance,
    '--agent',
    agent,
    '--model',
    'opus',
    '--git-name',
    'Kurumi',
    '--git-email',
    'k@example.com',
    ...(app ? ['--slack-credential', app] : []),
  ])
  await assignConnections(instance, agent)
  return result
}

const configureInstance = async (name: string, app: string) => {
  await configureAgent(name, 'kurumi', app)
  await h.run(['instance', 'set', name, '--slack-user', 'U1'])
}

const hostConfig = () => ({ origin: h.origin, places: h.places, homePath: h.home })

const start = (
  instance: string,
  options: { timeoutMs?: number; hang?: boolean; config?: object } = {},
) => {
  const file = join(h.dir, 'keychain.json')
  writeFileSync(file, JSON.stringify(Object.fromEntries(h.keychain.entries)))
  const child = Bun.spawn(
    [
      'bun',
      fixture,
      JSON.stringify(options.config ?? hostConfig()),
      instance,
      file,
      String(options.timeoutMs ?? 5000),
      options.hang ? 'hang' : '',
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  children.push(child)
  return child
}

const ready = async (child: (typeof children)[number]) => {
  const { value } = await child.stdout.getReader().read()
  expect(new TextDecoder().decode(value)).toContain('ready')
}

const stderrOf = (child: (typeof children)[number]) => new Response(child.stderr).text()

describe.skipIf(!lockSupported)('host startup', () => {
  test('a missing instance, an instance with no Slack app and a Slack app with no Slack user exit with the config code', async () => {
    await setupBase()
    expect(await start('nope').exited).toBe(exitCodes.config)

    await h.run(['instance', 'create', 'bare'])
    expect(await start('bare').exited).toBe(exitCodes.config)

    await h.run(['instance', 'create', 'nouser'])
    await configureAgent('nouser', 'kurumi', 'app-a')
    expect(await start('nouser').exited).toBe(exitCodes.config)
  })

  test('an instance with two agents starts, even when one has no Slack app and no settings', async () => {
    await setupBase()
    await createInstance('dev', 'app-a')
    await configureAgent('dev', 'work', 'app-b')
    await h.run(['agent', 'set', 'dev', '--agent', 'idle'])
    await ready(start('dev'))
  })

  test('an agent with a Slack app but no git name exits with the config code and names the agent', async () => {
    await setupBase()
    await createInstance('dev', 'app-a')
    await h.run(['agent', 'set', 'dev', '--agent', 'work', '--slack-credential', 'app-b'])
    const child = start('dev')
    expect(await child.exited).toBe(exitCodes.config)
    expect(await stderrOf(child)).toContain('agent work')
  })

  test('a home the host may not open exits with the config code and is never created', async () => {
    const stray = join(h.dir, 'stray')
    mkdirSync(stray)
    writeFileSync(join(stray, 'credentials.json'), '{}')
    await h.run(['instance', 'create', 'dev'])
    const config = (origin: object, homePath: string) => ({ origin, places: h.places, homePath })
    const cases = [
      config(h.origin, join(h.dir, 'missing')),
      config(h.origin, join(h.dir, 'empty-dir')),
      config(h.otherWorktree(), h.home),
      config(h.releaseOrigin(), h.home),
      config(h.origin, stray),
      config(h.origin, h.places.productionHome),
    ]
    mkdirSync(join(h.dir, 'empty-dir'))
    for (const c of cases) {
      const child = start('dev', { config: c })
      expect(await child.exited).toBe(exitCodes.config)
    }
    for (const path of ['missing', 'empty-dir', 'stray'])
      expect(existsSync(join(h.dir, path, 'home.json'))).toBe(false)
    expect(existsSync(h.places.productionHome)).toBe(false)
  })

  for (const kind of schemaBreaks)
    test(`a ${kind} migration exits with the config code until kurumi migrate fixes it`, async () => {
      await setupBase()
      await createInstance('dev')
      breakSchema(join(h.home, 'instances/dev/kurumi.db'), kind)
      const child = start('dev')
      expect(await child.exited).toBe(exitCodes.config)
      expect(await stderrOf(child)).toContain('does not match this code')
      if (kind !== 'pending') return
      expect((await h.run(['migrate'])).code).toBe(0)
      await configureInstance('dev', 'app-a')
      await ready(start('dev'))
    })

  test('an agent without its config directory exits with the config code until kurumi migrate makes it', async () => {
    await setupBase()
    await createInstance('dev')
    rmSync(join(h.home, 'instances/dev/agents/kurumi/config'), { recursive: true })
    const child = start('dev')
    expect(await child.exited).toBe(exitCodes.config)
    expect(await stderrOf(child)).toContain('kurumi migrate')
    expect((await h.run(['migrate'])).code).toBe(0)
    await ready(start('dev'))
  })

  test('a name that breaks the rule exits with the config code', async () => {
    expect(await start('../x').exited).toBe(exitCodes.config)
  })

  test('a value missing from the keychain exits with the credential code and names it', async () => {
    await setupBase()
    await createInstance('dev')
    h.keychain.entries.delete(
      JSON.parse(await Bun.file(join(h.home, 'credentials.json')).text()).credentials.find(
        (r: { name: string }) => r.name === 'app-a',
      ).id,
    )
    const child = start('dev')
    expect(await child.exited).toBe(exitCodes.credential)
    expect(await stderrOf(child)).toContain('app-a')
  })

  test('an agent with no model Connection, or one that is off the CLI route, exits with the config code and names the agent', async () => {
    await setupBase()
    await createInstance('dev')
    expect((await h.run(['assignment', 'remove', 'dev', 'claude', '--cli'])).code).toBe(0)
    const offRoute = start('dev')
    expect(await offRoute.exited).toBe(exitCodes.config)
    expect(await stderrOf(offRoute)).toContain('agent kurumi')
    expect((await h.run(['assignment', 'remove', 'dev', 'claude'])).code).toBe(0)
    const none = start('dev')
    expect(await none.exited).toBe(exitCodes.config)
    const message = await stderrOf(none)
    expect(message).toContain('agent kurumi')
    expect(message).toContain('--from anthropic')
    expect((await h.run(['assignment', 'add', 'dev', 'claude', '--cli', '--allow'])).code).toBe(0)
    await ready(start('dev'))
  })

  test('an assignment to a credential of the old ledger that was not imported exits with the credential code and points to the import', async () => {
    await setupBase()
    await createInstance('dev')
    await h.run(['credential', 'add', 'old', '--kind', 'model'], [tokens.model])
    const id = JSON.parse(await Bun.file(join(h.home, 'credentials.json')).text()).credentials.find(
      (r: { name: string }) => r.name === 'old',
    ).id
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'))
    db.run("INSERT INTO assignments VALUES ('kurumi', ?, 'allow')", [id])
    db.close()
    const child = start('dev')
    expect(await child.exited).toBe(exitCodes.credential)
    const message = await stderrOf(child)
    expect(message).toContain('agent kurumi')
    expect(message).toContain('old')
    expect(message).toContain('kurumi connection import')
  })

  test('a credential that is not in the ledger exits with the credential code', async () => {
    await setupBase()
    await createInstance('dev')
    rmSync(join(h.home, 'credentials.json'))
    expect(await start('dev').exited).toBe(exitCodes.credential)
  })

  test('a ledger newer than this code exits with the credential code and names the reason', async () => {
    await setupBase()
    await createInstance('dev')
    const file = join(h.home, 'credentials.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(await Bun.file(file).text()), version: 99 }))
    const child = start('dev')
    expect(await child.exited).toBe(exitCodes.credential)
    expect(await stderrOf(child)).toContain('version 99')
  })

  test('a keychain read that never returns is cut off and exits with the credential code', async () => {
    await setupBase()
    await createInstance('dev')
    const child = start('dev', { hang: true, timeoutMs: 300 })
    expect(await child.exited).toBe(exitCodes.credential)
    expect(await stderrOf(child)).toContain('300 ms')
  })

  test('a host does not start while an update holds the lock, and writes its release when it runs', async () => {
    await setupBase()
    await createInstance('dev')
    const fd = tryLock(join(h.home, 'update.lock'))!
    expect(await start('dev').exited).toBe(exitCodes.lock)
    release(fd)
    await ready(start('dev'))
    expect(readFileSync(join(h.home, 'instances/dev/host.lock'), 'utf8')).toBe('worktree')
  })

  test('a host refused for a running update has taken its host lock before it looked', async () => {
    await setupBase()
    await createInstance('dev')
    const fd = tryLock(join(h.home, 'update.lock'))!
    expect(await start('dev').exited).toBe(exitCodes.lock)
    release(fd)
    expect(readFileSync(join(h.home, 'instances/dev/host.lock'), 'utf8')).toBe('worktree')
  })

  test('a development host runs the image of its own Dockerfile hash', async () => {
    await setupBase()
    await createInstance('dev')
    const child = start('dev')
    const { value } = await child.stdout.getReader().read()
    expect(new TextDecoder().decode(value).trim()).toBe(`ready ${agentImageTag()}`)
  })

  test('a second host on the same instance exits with the lock code and the first keeps running', async () => {
    await setupBase()
    await createInstance('dev')
    const first = start('dev')
    await ready(first)
    expect(await start('dev').exited).toBe(exitCodes.lock)
    expect(first.killed).toBe(false)
    await Bun.sleep(500)
    expect(await start('dev').exited).toBe(exitCodes.lock)
  })

  test('instances with different Slack apps run side by side', async () => {
    await setupBase()
    await createInstance('prod', 'app-a')
    await createInstance('dev', 'app-b')
    await ready(start('prod'))
    await ready(start('dev'))
  })

  test('a second instance on the same Slack app exits with the Slack app code and the first keeps running', async () => {
    await setupBase()
    await createInstance('prod')
    await createInstance('dev')
    const first = start('prod')
    await ready(first)
    const second = start('dev')
    expect(await second.exited).toBe(exitCodes.slackApp)
    expect(await stderrOf(second)).toContain('app-a')
    expect(first.killed).toBe(false)
  })

  test('two Kurumi Homes of one user cannot run the same Slack app at once', async () => {
    await setupBase()
    await createInstance('prod')
    const other = { origin: h.otherWorktree(), homeOverride: join(h.dir, 'home2') }
    const run = (argv: readonly string[], values: readonly string[] = []) =>
      h.run(argv, values, other)
    await addConnections(run)
    h.slack.identity.botId = 'B1'
    await run(['credential', 'add', 'app-a', '--kind', 'slack'], [tokens.app, tokens.bot])
    await run(['instance', 'create', 'dev'])
    await run([
      'agent',
      'set',
      'dev',
      '--git-name',
      'K',
      '--git-email',
      'k@example.com',
      '--slack-credential',
      'app-a',
    ])
    await assignConnections('dev', 'kurumi', run)
    await run(['instance', 'set', 'dev', '--slack-user', 'U1'])
    const first = start('prod')
    await ready(first)
    const second = start('dev', {
      config: { origin: other.origin, places: h.places, homePath: other.homeOverride },
    })
    expect(await second.exited).toBe(exitCodes.slackApp)
    expect(await stderrOf(second)).toContain('app-a')
    expect(first.killed).toBe(false)
  })

  test('an instance can be started again right after kill -9', async () => {
    await setupBase()
    await createInstance('prod')
    const first = start('prod')
    await ready(first)
    first.kill('SIGKILL')
    await first.exited
    await ready(start('prod'))
  })

  test('the Slack app can be taken by another instance right after kill -9', async () => {
    await setupBase()
    await createInstance('prod')
    await createInstance('dev')
    const first = start('prod')
    await ready(first)
    first.kill('SIGKILL')
    await first.exited
    await ready(start('dev'))
  })

  test('another process can read and write the instance DB while the host holds it', async () => {
    await setupBase()
    await createInstance('dev')
    await ready(start('dev'))
    const reader = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
    expect(
      reader.query("select count(*) as n from sqlite_master where name = 'sessions'").get(),
    ).toEqual({ n: 1 })
    reader.close()
    expect((await h.run(['agent', 'set', 'dev', '--model', 'sonnet'])).code).toBe(0)
    expect((await h.run(['instance', 'show', 'dev'])).out).toContain('model: sonnet')
    expect((await h.run(['instance', 'list'])).out).toBe('dev\trunning')
  })
})

const serveFixture = join(import.meta.dir, 'fixtures/serve-host.ts')

const serveHost = (
  instance: string,
  script: 'reply' | 'parked' = 'reply',
  extra: { steps?: unknown[][]; upstreams?: Record<string, string> } = {},
  config: object = hostConfig(),
) => {
  const file = join(h.dir, 'keychain.json')
  writeFileSync(file, JSON.stringify(Object.fromEntries(h.keychain.entries)))
  const child = Bun.spawn(
    [
      'bun',
      serveFixture,
      JSON.stringify(config),
      instance,
      file,
      h.slack.apiBase,
      script,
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

const dm = (id: string, conversation: string, ts: string) => ({
  type: 'events_api',
  envelope_id: id,
  payload: {
    event: {
      type: 'message',
      channel: conversation,
      channel_type: 'im',
      ts,
      text: 'やあ',
      user: 'U1',
    },
  },
})

const inChannel = (id: string, user: string, text: string, threadTs?: string) => ({
  type: 'events_api',
  envelope_id: id,
  payload: {
    event: {
      type: 'message',
      channel: 'C1',
      channel_type: 'channel',
      ts: id,
      ...(threadTs && { thread_ts: threadTs }),
      text,
      user,
    },
  },
})

const mention = (id: string, user: string, threadTs?: string) =>
  inChannel(id, user, `<@${h.slack.identity.botUserId}> 手伝って`, threadTs)

describe.skipIf(!lockSupported)('host with Slack', () => {
  test('two agents receive on their own Slack apps at the same time and reply through them', async () => {
    await addConnections()
    for (const [agent, botId] of [
      ['personal', 'B1'],
      ['work', 'B2'],
    ] as const) {
      h.slack.identity.botId = botId
      await h.run(
        ['credential', 'add', `app-${agent}`, '--kind', 'slack'],
        [`xapp-${agent}`, `xoxb-${agent}`],
      )
    }
    await h.run(['instance', 'create', 'dev'])
    await configureAgent('dev', 'kurumi', 'app-personal')
    await configureAgent('dev', 'work', 'app-work')
    await h.run(['instance', 'set', 'dev', '--slack-user', 'U1'])

    const host = serveHost('dev')
    await until('both apps connected', () => h.slack.openConnections() === 2)
    h.slack.send(dm('e1', 'D-PERSONAL', '1.1'), 'xapp-personal')
    h.slack.send(dm('e2', 'D-WORK', '1.1'), 'xapp-work')
    await until('both replied', () => h.slack.posts.length === 2)

    expect(h.slack.posts.map((p) => `${p.token} ${p.channel} ${p.text}`).toSorted()).toEqual([
      'xoxb-personal D-PERSONAL 返事',
      'xoxb-work D-WORK 返事',
    ])
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
    expect(
      db
        .query(
          'select c.agent, c.room from sessions s join conversations c on c.id = s.conversation_id order by c.agent',
        )
        .all(),
    ).toEqual([
      { agent: 'kurumi', room: 'D-PERSONAL' },
      { agent: 'work', room: 'D-WORK' },
    ])
    db.close()
    host.kill()
    const logs = (await new Response(host.stdout).text()).split('\n').filter(Boolean)
    expect(
      logs
        .map((l) => JSON.parse(l))
        .filter((l) => l.event === 'slack-app')
        .map((l) => `${l.agent} ${l.botUserId}`)
        .toSorted(),
    ).toEqual(['kurumi UBOT1', 'work UBOT1'])
  })

  test('access set takes effect from the next message without a restart, and an unallowed mention is answered to the user only', async () => {
    await setupBase()
    await createInstance('dev')
    const host = serveHost('dev')
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1.1', 'U1'))
    h.slack.send(mention('1.2', 'UOTHER'))
    h.slack.send(mention('1.4', 'U1', '1.0'))
    await until('all acked', () => h.slack.acks.length === 3)
    await until('guidance', () => h.slack.ephemerals.length === 2)
    expect(h.slack.ephemerals.find((e) => e.thread_ts === undefined)).toMatchObject({
      channel: 'C1',
      user: 'U1',
      token: tokens.bot,
    })
    expect(h.slack.ephemerals.find((e) => e.thread_ts === '1.0')).toMatchObject({
      channel: 'C1',
      user: 'U1',
    })
    expect(h.slack.ephemerals[0]?.text).toContain(
      'kurumi access set dev --agent kurumi --conversation C1 --access user',
    )

    const set = await h.run([
      'access',
      'set',
      'dev',
      '--agent',
      'kurumi',
      '--conversation',
      'C1',
      '--access',
      'everyone',
    ])
    expect(set.code).toBe(0)
    expect((await h.run(['access', 'list', 'dev'])).out).toBe('kurumi\tC1\teveryone')

    h.slack.send(mention('1.3', 'UOTHER'))
    await until('replied', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ channel: 'C1', text: '返事' })
    expect(h.slack.ephemerals).toHaveLength(2)
    host.kill()
  })

  test('a mention in a channel is answered in the thread under that message, the thread continues it, and the posted ts are recorded', async () => {
    await setupBase()
    await createInstance('dev')
    expect(
      (await h.run(['access', 'set', 'dev', '--conversation', 'C1', '--access', 'user'])).code,
    ).toBe(0)
    const host = serveHost('dev')
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1700.1', 'U1'))
    await until('replied in the thread', () => h.slack.posts.length === 1)
    h.slack.send(mention('1700.2', 'U1', '1700.1'))
    await until('replied in the same thread', () => h.slack.posts.length === 2)

    expect(h.slack.posts.map((p) => [p.channel, p.thread_ts, p.text])).toEqual([
      ['C1', '1700.1', '返事'],
      ['C1', '1700.1', '返事'],
    ])
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
    expect(
      db
        .query('select thread_root, parent_id is null as parent from conversations order by id')
        .all(),
    ).toEqual([
      { thread_root: '', parent: 1 },
      { thread_root: '1700.1', parent: 0 },
    ])
    expect(
      db
        .query(
          'select c.thread_root, count(*) as n from sessions s join conversations c on c.id = s.conversation_id group by c.thread_root',
        )
        .all(),
    ).toEqual([{ thread_root: '1700.1', n: 1 }])
    const postedTs = () =>
      db.query('select platform_message_id from outbound_posts order by id').all()
    // Host は投稿の API が返った後で ts を書くので、偽の Slack に投稿が見えた時点ではまだ無いことがある。
    await until('posted ts recorded', () => postedTs().length === 2)
    expect(postedTs()).toEqual(h.slack.posts.map((p) => ({ platform_message_id: p.ts })))
    db.close()
    host.kill()
  })

  test('style set takes effect from the next message without a restart: a message without a mention starts a turn in a timeline channel, and a message from someone not allowed is only kept', async () => {
    await setupBase()
    await createInstance('dev')
    expect(
      (await h.run(['access', 'set', 'dev', '--conversation', 'C1', '--access', 'user'])).code,
    ).toBe(0)
    const host = serveHost('dev')
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(inChannel('1.1', 'U1', '雑談'))
    await until('acked', () => h.slack.acks.length === 1)
    await Bun.sleep(100)
    expect(h.slack.posts).toEqual([])

    const set = await h.run(['style', 'set', 'dev', '--conversation', 'C1', '--style', 'timeline'])
    expect(set.code).toBe(0)
    h.slack.send(inChannel('1.2', 'U1', '雑談'))
    await until('replied in the main stream', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ channel: 'C1', text: '返事' })
    expect(h.slack.posts[0]?.thread_ts).toBeUndefined()

    h.slack.send(inChannel('1.3', 'UOTHER', '雑談'))
    await until('acked', () => h.slack.acks.length === 3)
    await Bun.sleep(100)
    expect(h.slack.posts).toHaveLength(1)
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
    expect(
      db
        .query(
          'select platform_message_id as id, wakes, turn_id is not null as turn from inbound_messages order by id',
        )
        .all(),
    ).toEqual([
      { id: '1.1', wakes: 0, turn: 1 },
      { id: '1.2', wakes: 1, turn: 1 },
      { id: '1.3', wakes: 0, turn: 0 },
    ])
    db.close()
    host.kill()
  })

  test('a mention inside a thread reads the earlier thread messages once, keeps them in the history, and from then on messages without a mention are answered', async () => {
    await setupBase()
    await createInstance('dev')
    expect(
      (await h.run(['access', 'set', 'dev', '--conversation', 'C1', '--access', 'user'])).code,
    ).toBe(0)
    h.slack.users.set('UOTHER', 'Alice')
    h.slack.threads.set('C1:1.0', [
      { ts: '1.0', user: 'UOTHER', text: '根の発言' },
      { ts: '1.1', user: 'U1', text: '加わる前の発言' },
      { ts: '1.2', user: 'U1', text: `<@${h.slack.identity.botUserId}> 手伝って` },
      { ts: '1.3', user: 'U1', text: '加わった後の発言' },
    ])
    const host = serveHost('dev')
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(inChannel('1.1', 'U1', '加わる前の発言', '1.0'))
    await until('acked', () => h.slack.acks.length === 1)
    await Bun.sleep(100)
    expect(h.slack.posts).toEqual([])

    h.slack.send(mention('1.2', 'U1', '1.0'))
    await until('replied after the mention', () => h.slack.posts.length === 1)
    h.slack.send(inChannel('1.3', 'U1', '加わった後の発言', '1.0'))
    await until('replied without a mention', () => h.slack.posts.length === 2)

    expect(h.slack.posts.map((p) => [p.channel, p.thread_ts])).toEqual([
      ['C1', '1.0'],
      ['C1', '1.0'],
    ])
    expect(h.slack.lookups.filter((l) => l.startsWith('conversations.replies'))).toEqual([
      'conversations.replies C1 1.0',
    ])
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
    // 返事が届いてから、ターンを閉じて受信に結果を書くまでに間がある。
    await until(
      'turn closed',
      () =>
        db
          .query<{ n: number }, []>(
            'select count(*) as n from inbound_messages where outcome is null',
          )
          .get()?.n === 0,
    )
    expect(
      db
        .query(
          'select i.platform_message_id as id, i.sender_name as name, i.wakes, i.outcome from inbound_messages i order by i.id',
        )
        .all(),
    ).toEqual([
      { id: '1.0', name: 'Alice', wakes: 0, outcome: 'answered' },
      { id: '1.1', name: 'U1', wakes: 0, outcome: 'answered' },
      { id: '1.2', name: 'U1', wakes: 1, outcome: 'answered' },
      { id: '1.3', name: 'U1', wakes: 1, outcome: 'answered' },
    ])
    db.close()
    host.kill()
  })

  test('access lowered with the CLI while a turn runs stops that turn and tells the conversation', async () => {
    await setupBase()
    await createInstance('dev')
    const access = (level: string) =>
      h.run(['access', 'set', 'dev', '--conversation', 'C1', '--access', level])
    expect((await access('everyone')).code).toBe(0)
    const host = serveHost('dev', 'parked')
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(mention('1.1', 'UOTHER'))
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
    const turnStates = () => db.query('select state from turns').all()
    await until('turn running', () => turnStates().length === 1)

    expect((await access('none')).code).toBe(0)
    await until('stopped', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ channel: 'C1', text: '作業を中断しました。' })
    expect(turnStates()).toEqual([{ state: 'interrupted' }])
    expect(db.query('select status from sessions').all()).toEqual([{ status: 'active' }])
    db.close()
    host.kill()
  })
})

const stopFrom = (id: string, user: string) =>
  h.slack.sendStop({ envelopeId: id, channel: 'D1', user, threadTs: '1.1' })
const turnStates = (db: Database) => db.query('select state from turns').all()

describe.skipIf(!lockSupported)('host Working Indicator', () => {
  test('shows processing while a turn runs, clears it when the turn ends, and a stop from the user interrupts the turn', async () => {
    await setupBase()
    await createInstance('dev')
    const host = serveHost('dev', 'parked')
    await until('connected', () => h.slack.openConnections() === 1)
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })

    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('processing', () => h.slack.statuses.length === 1)
    expect(h.slack.statuses[0]).toEqual({
      token: tokens.bot,
      channel_id: 'D1',
      thread_ts: '1.1',
      status: 'processing',
    })

    stopFrom('s1', 'U1')
    await until('cleared', () => h.slack.statuses.length === 2)
    expect(h.slack.statuses[1]).toMatchObject({ thread_ts: '1.1', status: 'active' })
    await until('notice', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]).toMatchObject({ channel: 'D1', text: '作業を中断しました。' })
    expect(turnStates(db)).toEqual([{ state: 'interrupted' }])
    db.close()
    host.kill()
  })

  test('a stop from someone the conversation does not allow is dropped, and the turn keeps its indicator', async () => {
    await setupBase()
    await createInstance('dev')
    const host = serveHost('dev', 'parked')
    await until('connected', () => h.slack.openConnections() === 1)
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })

    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('processing', () => h.slack.statuses.length === 1)
    stopFrom('s1', 'UOTHER')
    await until('acked', () => h.slack.acks.some((a) => a.envelope_id === 's1'))
    await Bun.sleep(200)
    expect(turnStates(db)).toEqual([{ state: 'running' }])
    expect(h.slack.statuses.map((s) => s.status)).toEqual(['processing'])
    expect(h.slack.posts).toEqual([])
    db.close()
    host.kill()
  })

  test('an indicator left by a host that was killed is cleared when the next host starts', async () => {
    await setupBase()
    await createInstance('dev')
    const first = serveHost('dev', 'parked')
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('processing', () => h.slack.statuses.length === 1)
    first.kill(9)
    await first.exited

    serveHost('dev', 'parked')
    await until('cleared by the next host', () =>
      h.slack.statuses.some((s) => s.status === 'active' && s.thread_ts === '1.1'),
    )
    expect(h.slack.statuses[0]?.status).toBe('processing')
  })
})

const recordImage = (id: string) => {
  mkdirSync(join(h.home, 'images'), { recursive: true })
  writeFileSync(join(h.home, 'images', 'a'.repeat(40)), `${id}\n`)
  writeFileSync(join(h.home, 'images', `${'a'.repeat(40)}.connector`), `${id}\n`)
}

describe.skipIf(!lockSupported)('host release', () => {
  beforeEach(() => {
    h.cleanup()
    h = harness('release')
  })

  test('a release host runs the recorded image ID, and without a record exits with the image code', async () => {
    await setupBase()
    await createInstance('prod')
    const child = start('prod')
    expect(await child.exited).toBe(exitCodes.image)
    expect(await stderrOf(child)).toContain('kurumi update')

    recordImage('sha256:0123abcd')
    const running = start('prod')
    const { value } = await running.stdout.getReader().read()
    expect(new TextDecoder().decode(value).trim()).toBe('ready sha256:0123abcd')
  })

  test('write commands of another release are refused while the host runs, and pass once it is killed', async () => {
    await setupBase()
    await createInstance('dev')
    recordImage('sha256:0123abcd')
    const host = start('dev')
    await ready(host)
    const commit = 'a'.repeat(40)
    expect(readFileSync(join(h.home, 'instances/dev/host.lock'), 'utf8')).toBe(commit)

    const elsewhere = {
      origin: { kind: 'release', root: h.origin.root, commit: 'b'.repeat(40) },
    } as const
    const refused = await h.run(['agent', 'set', 'dev', '--model', 'opus'], [], elsewhere)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain(commit)
    expect(refused.err).toContain('b'.repeat(40))
    expect((await h.run(['instance', 'list'], [], elsewhere)).code).toBe(0)
    expect((await h.run(['agent', 'set', 'dev', '--model', 'opus'])).code).toBe(0)

    host.kill('SIGKILL')
    await host.exited
    expect((await h.run(['agent', 'set', 'dev', '--model', 'sonnet'], [], elsewhere)).code).toBe(0)
  })
})

const gatewayRows = () => {
  const db = new Database(join(h.home, 'instances/dev/kurumi.db'), { readonly: true })
  try {
    return db.query<Record<string, unknown>, []>('select * from gateway_requests order by id').all()
  } finally {
    db.close()
  }
}

describe.skipIf(!lockSupported)('host with a Connection', () => {
  const secret = 'made-up-credential-value-for-tests'
  const queryValue = 'made-up-query-value-for-tests'
  const destination = 'api.example.test'

  test('a Connection assigned while the host runs puts its value on the Agent request from the next one, and an unassigned Agent gets nothing', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    const host = serveHost('dev', 'reply', {
      steps: [
        [
          {
            kind: 'http',
            url: `https://${destination}/v1/x?k=${queryValue}`,
            headers: { authorization: 'Bearer container-fake' },
            say: true,
          },
        ],
      ],
      upstreams: { [`${destination}:443`]: upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)

    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('the first reply', () => h.slack.posts.length === 1)
    expect(upstream.requests).toHaveLength(0)

    expect(
      (
        await h.run(
          ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
          [secret],
        )
      ).code,
    ).toBe(0)
    expect((await h.run(['assignment', 'add', 'dev', 'inbox', '--cli', '--allow'])).code).toBe(0)
    h.slack.send(dm('e2', 'D1', '2.1'))
    await until('the second reply', () => h.slack.posts.length === 2)
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]).toMatchObject({
      path: '/v1/x',
      query: `?k=${queryValue}`,
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(h.slack.posts[1]?.text).toStartWith('200 ')

    expect((await h.run(['assignment', 'remove', 'dev', 'inbox'])).code).toBe(0)
    h.slack.send(dm('e3', 'D1', '3.1'))
    await until('the third reply', () => h.slack.posts.length === 3)
    expect(upstream.requests).toHaveLength(1)
    expect([h.slack.posts[0]?.text, h.slack.posts[2]?.text]).toEqual([
      expect.stringContaining('403'),
      expect.stringContaining('403'),
    ])

    host.kill()
    upstream.stop()
    const rows = gatewayRows()
    expect(rows.filter((r) => r['route'] === 'cli')).toEqual([
      expect.objectContaining({
        connection_name: 'inbox',
        host: destination,
        port: 443,
        method: 'GET',
        path: '/v1/x',
        query_names: '["k"]',
        decision: 'allow',
        rule: 'default',
        outcome: 'sent',
        status: 200,
      }),
    ])
    expect(rows.every((r) => r['outcome'] !== null && r['turn_id'] !== null)).toBe(true)
    const output = await new Response(host.stdout).text()
    const everything = [output, await new Response(host.stderr).text(), JSON.stringify(rows)]
    for (const text of everything)
      for (const forbidden of [secret, queryValue]) expect(text).not.toContain(forbidden)
  })

  test('the model API and GitHub go the way of a Connection, a replaced value is on the next request without a restart, and no real value leaves the host', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    const host = serveHost('dev', 'reply', {
      steps: [
        [
          {
            kind: 'http',
            url: 'https://api.anthropic.com/v1/models',
            headers: { authorization: 'Bearer container-fake', 'x-api-key': 'container-fake' },
          },
          {
            kind: 'http',
            url: 'https://api.github.com/user',
            headers: { authorization: 'Bearer container-fake' },
            say: true,
          },
        ],
      ],
      upstreams: {
        'api.anthropic.com:443': upstream.origin,
        'api.github.com:443': upstream.origin,
      },
    })
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('e1', 'D1', '1.1'))
    await until('the first reply', () => h.slack.posts.length === 1)
    expect(upstream.requests.map((q) => [q.path, q.headers['authorization']])).toEqual([
      ['/v1/models', `Bearer ${tokens.model}`],
      ['/user', `Bearer ${tokens.github}`],
    ])
    expect(upstream.requests[0]?.headers['x-api-key']).toBeUndefined()

    const next = 'github_pat_replacement'
    h.provider.accounts.set(next, 'octocat')
    expect((await h.run(['connection', 'replace', 'gh'], [next])).code).toBe(0)
    h.slack.send(dm('e2', 'D1', '2.1'))
    await until('the second reply', () => h.slack.posts.length === 2)
    expect(upstream.requests.at(-1)?.headers['authorization']).toBe(`Bearer ${next}`)

    host.kill()
    upstream.stop()
    expect(
      gatewayRows()
        .filter((r) => r['route'] === 'cli')
        .map((r) => [r['connection_name'], r['host'], r['rule'], r['outcome']]),
    ).toEqual([
      ['claude', 'api.anthropic.com', 'default', 'sent'],
      ['gh', 'api.github.com', 'default', 'sent'],
      ['claude', 'api.anthropic.com', 'default', 'sent'],
      ['gh', 'api.github.com', 'default', 'sent'],
    ])
    const output = [await new Response(host.stdout).text(), await new Response(host.stderr).text()]
    for (const text of [...output, JSON.stringify(gatewayRows())])
      for (const forbidden of [tokens.model, tokens.github, next])
        expect(text).not.toContain(forbidden)
  })

  const refusedHttp = (path: string) => ({
    kind: 'http' as const,
    url: `https://${destination}${path}`,
    headers: { authorization: 'Bearer container-fake' },
    say: true,
  })

  test('a Rule added or removed while the host runs takes effect from the next request, and an Assignment without --allow asks, which the CLI route refuses with a reason', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    expect(
      (
        await h.run(
          ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
          [secret],
        )
      ).code,
    ).toBe(0)
    expect((await h.run(['assignment', 'add', 'dev', 'inbox', '--cli'])).code).toBe(0)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toContain('ask')
    const host = serveHost('dev', 'reply', {
      steps: [[refusedHttp('/repos/o/r/issues/1')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)

    const turn = async (n: number) => {
      h.slack.send(dm(`r${n}`, 'D1', `${n}.1`))
      await until(`reply ${n}`, () => h.slack.posts.length === n)
      return h.slack.posts[n - 1]?.text ?? ''
    }
    expect(await turn(1)).toContain('approval-required')
    expect(upstream.requests).toHaveLength(0)

    const added = await h.run([
      'rule',
      'add',
      'dev',
      'inbox',
      '--decision',
      'allow',
      '--method',
      'GET',
      '--path',
      '/repos/*/*/issues/**',
    ])
    expect(added.code).toBe(0)
    const id = /added rule (\d+)/.exec(added.out)?.[1] ?? ''
    expect((await h.run(['rule', 'list', 'dev', '--connection', 'inbox'])).out).toContain(
      `${id}\tkurumi\tinbox\tallow\tGET\t*\t/repos/*/*/issues/**\tcli`,
    )
    expect(await turn(2)).toStartWith('200 ')
    expect(upstream.requests.map((q) => q.path)).toEqual(['/repos/o/r/issues/1'])

    expect((await h.run(['rule', 'remove', 'dev', id])).code).toBe(0)
    expect(await turn(3)).toContain('approval-required')
    expect(
      (
        await h.run([
          'rule',
          'add',
          'dev',
          'inbox',
          '--decision',
          'deny',
          '--method',
          '*',
          '--path',
          '/**',
        ])
      ).code,
    ).toBe(0)
    expect(await turn(4)).toContain('"refused":"denied"')
    expect(upstream.requests).toHaveLength(1)

    host.kill()
    upstream.stop()
    expect(
      gatewayRows()
        .filter((r) => r['route'] === 'cli')
        .map((r) => [r['decision'], r['rule'], r['outcome'], r['refusal'], r['status']]),
    ).toEqual([
      ['ask', 'default', 'refused', 'approval-required', null],
      ['allow', `${id}: allow GET /repos/*/*/issues/**`, 'sent', null, 200],
      ['ask', 'default', 'refused', 'approval-required', null],
      ['deny', `${Number(id) + 1}: deny * /**`, 'refused', 'denied', null],
    ])
  })

  test('--allow assigns with allow as the Default Decision, so a request no Rule matches goes through', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    await h.run(
      ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
      [secret],
    )
    expect((await h.run(['assignment', 'add', 'dev', 'inbox', '--cli', '--allow'])).code).toBe(0)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toContain('allow')
    const host = serveHost('dev', 'reply', {
      steps: [[refusedHttp('/anything')]],
      upstreams: { [`${destination}:443`]: upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)
    h.slack.send(dm('a1', 'D1', '1.1'))
    await until('the reply', () => h.slack.posts.length === 1)
    expect(h.slack.posts[0]?.text).toStartWith('200 ')
    host.kill()
    upstream.stop()
  })

  test('a second Connection with the same destination cannot be assigned to the CLI route of one Agent, and a Rule needs an assigned Connection and a valid pattern', async () => {
    await setupBase()
    await createInstance('dev')
    for (const name of ['first', 'second'])
      await h.run(['connection', 'add', name, '--destination', destination], [])
    expect((await h.run(['assignment', 'add', 'dev', 'first', '--cli'])).code).toBe(0)
    const taken = await h.run(['assignment', 'add', 'dev', 'second', '--cli'])
    expect(taken.code).not.toBe(0)
    expect(taken.err).toContain('first')
    expect((await h.run(['assignment', 'list', 'dev'])).out).not.toContain('second')
    expect((await h.run(['instance', 'show', 'dev'])).out).toContain(
      `assignment: first default: ask cli: ${destination}:443 rules: 0`,
    )

    const rule = (connection: string, path: string) =>
      h.run([
        'rule',
        'add',
        'dev',
        connection,
        '--decision',
        'allow',
        '--method',
        'GET',
        '--path',
        path,
      ])
    const unassigned = await rule('second', '/x')
    expect(unassigned.code).not.toBe(0)
    expect(unassigned.err).toContain('not assigned')
    for (const path of ['x', '/a/**/b', '/a/b*', '/a/%41'])
      expect((await rule('first', path)).code).not.toBe(0)
    expect((await h.run(['rule', 'list', 'dev'])).out).toBe('')
    expect((await h.run(['rule', 'remove', 'dev', '99'])).code).not.toBe(0)
  })

  const stepsTo = (path: string) => [
    [
      {
        kind: 'http',
        url: `https://${destination}${path}`,
        headers: { authorization: 'Bearer container-fake' },
        say: true,
      },
    ],
  ]

  test('replace, stop and resume take effect from the next request, without restarting the host', async () => {
    await setupBase()
    await createInstance('dev')
    const upstream = fakeUpstream()
    const host = serveHost('dev', 'reply', {
      steps: stepsTo('/v1/x'),
      upstreams: { [`${destination}:443`]: upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)
    await h.run(
      ['connection', 'add', 'inbox', '--destination', destination, '--header', 'authorization'],
      [secret],
    )
    await h.run(['assignment', 'add', 'dev', 'inbox', '--cli', '--allow'])

    let n = 0
    const turn = async () => {
      n += 1
      const before = h.slack.posts.length
      h.slack.send(dm(`s${n}`, 'D1', `${n}.1`))
      await until(`reply ${n}`, () => h.slack.posts.length === before + 1)
      return h.slack.posts[before]!.text
    }
    const authorizations = () => upstream.requests.map((r) => r.headers.authorization)

    expect(await turn()).toStartWith('200 ')
    const replaced = 'made-up-replacement-value-for-tests'
    expect((await h.run(['connection', 'replace', 'inbox'], [replaced])).code).toBe(0)
    expect(await turn()).toStartWith('200 ')
    expect(authorizations()).toEqual([`Bearer ${secret}`, `Bearer ${replaced}`])

    expect((await h.run(['connection', 'stop', 'inbox'])).code).toBe(0)
    const refused = await turn()
    expect(refused).toStartWith('403 ')
    expect(refused).toContain('connection-stopped')
    expect(upstream.requests).toHaveLength(2)

    expect((await h.run(['connection', 'resume', 'inbox'])).code).toBe(0)
    expect(await turn()).toStartWith('200 ')
    expect(authorizations()).toEqual([
      `Bearer ${secret}`,
      `Bearer ${replaced}`,
      `Bearer ${replaced}`,
    ])

    host.kill()
    upstream.stop()
    for (const text of [
      await new Response(host.stdout).text(),
      await new Response(host.stderr).text(),
    ])
      for (const forbidden of [secret, replaced]) expect(text).not.toContain(forbidden)
  })
})

const keyFile = () => {
  const [name] = readdirSync(h.places.keys)
  return join(h.places.keys, name ?? '')
}
const setup = async () => {
  await setupBase()
  await createInstance('dev')
  await h.run(
    [
      'connection',
      'add',
      'inbox',
      '--destination',
      'api.example.test',
      '--header',
      'authorization',
    ],
    ['made-up-credential-value-for-tests'],
  )
}
const refusal = async (config?: object) => {
  const child = serveHost('dev', 'reply', {}, config)
  const code = await child.exited
  return { code, err: await stderrOf(child) }
}

describe.skipIf(!lockSupported)('host and the key of the connection store', () => {
  test('a store whose key file is missing or does not match exits with the credential code, names both ways out, and makes no key', async () => {
    await setup()
    const file = keyFile()
    const original = readFileSync(file, 'utf8')
    for (const lose of [() => rmSync(file), () => writeFileSync(file, `${'ab'.repeat(32)}\n`)]) {
      lose()
      const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined
      const r = await refusal()
      expect(r.code).toBe(exitCodes.credential)
      expect(r.err).toContain('restore the key file')
      expect(r.err).toContain('kurumi connection discard-credentials --yes')
      expect(existsSync(file) ? readFileSync(file, 'utf8') : undefined).toBe(before)
    }
    writeFileSync(file, original)
    serveHost('dev')
    await until('the right key starts it', () => h.slack.openConnections() === 1)
  })

  test('without a store it exits with the credential code and points at kurumi migrate', async () => {
    await setup()
    rmSync(join(h.home, 'connections.db'))
    const r = await refusal()
    expect(r.code).toBe(exitCodes.credential)
    expect(r.err).toContain('kurumi migrate')
  })

  test('a key file that would sit inside the Kurumi Home keeps the host from starting', async () => {
    await setup()
    const inside = placesOf(join(h.home, 'user'))
    const r = await refusal({ origin: h.origin, places: inside, homePath: h.home })
    expect(r.code).toBe(exitCodes.credential)
    expect(r.err).toContain('inside the Kurumi Home')
  })
})

// 名前を引けない宛先なので、方針を通ったものは `address` で、通らなかったものは `egress` で断られる。
const kinds = (texts: (string | undefined)[]) =>
  texts.map((t) => /"refused":"(\w+)"/.exec(t ?? '')?.[1] ?? t)
const turns = () => {
  let n = 0
  return async () => {
    n++
    h.slack.send(dm(`e${n}`, 'D1', `${n}.1`))
    await until(`reply ${n}`, () => h.slack.posts.length === n)
    return h.slack.posts[n - 1]?.text
  }
}

describe.skipIf(!lockSupported)('host with an Egress Policy', () => {
  test('a restricted Agent reaches only its CLI route and added hosts, and a change takes effect from the next request', async () => {
    await setupBase()
    await createInstance('dev')
    const blocked = 'http://blocked.example.test/x'
    const upstream = fakeUpstream()
    const host = serveHost('dev', 'reply', {
      steps: [
        [{ kind: 'http', url: blocked, say: true }],
        [{ kind: 'http', url: blocked, say: true }],
        [{ kind: 'http', url: blocked, say: true }],
        [{ kind: 'http', url: blocked, say: true }],
        [{ kind: 'http', url: 'https://api.example.test/v1/x', say: true }],
      ],
      upstreams: { 'api.example.test:443': upstream.origin },
    })
    await until('connected', () => h.slack.openConnections() === 1)
    const next = turns()
    const run = (...args: string[]) => h.run(args).then((r) => expect(r.code).toBe(0))

    const replies = [await next()]
    await run('egress', 'allow', 'dev', '--host', 'blocked.example.test')
    replies.push(await next())
    await run('egress', 'disallow', 'dev', '--host', 'blocked.example.test')
    replies.push(await next())
    await run('egress', 'set', 'dev', '--policy', 'open')
    replies.push(await next())
    expect(kinds(replies)).toEqual(['egress', 'address', 'egress', 'address'])

    await run('egress', 'set', 'dev', '--policy', 'restricted')
    const add = ['connection', 'add', 'api', '--destination', 'api.example.test']
    expect((await h.run([...add, '--header', 'x-key'], ['made-up-value'])).code).toBe(0)
    await run('assignment', 'add', 'dev', 'api', '--cli', '--allow')
    replies.push(await next())
    expect(replies[4]).toStartWith('200 ')
    expect(upstream.requests).toHaveLength(1)
    host.kill()
    upstream.stop()
  })

  test('an open Agent still cannot reach the host, a LAN or an internal address', async () => {
    await setupBase()
    await createInstance('dev')
    const targets = ['127.0.0.1:9', '169.254.169.254', '[::1]:9']
    const host = serveHost('dev', 'reply', {
      steps: targets.map((t) => [{ kind: 'http', url: `http://${t}/x`, say: true }]),
    })
    await until('connected', () => h.slack.openConnections() === 1)
    expect((await h.run(['egress', 'set', 'dev', '--policy', 'open'])).code).toBe(0)
    const next = turns()
    const replies: (string | undefined)[] = []
    for (const _ of targets) replies.push(await next())
    expect(kinds(replies)).toEqual(targets.map(() => 'address'))
    host.kill()
  })
})
