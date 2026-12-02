import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { backupMemory } from '@kurumi/agent-runtime/memory'

import { breakSchema, harness, schemaBreaks, tokens } from './cli-harness.ts'
import { type CommandSpec, commands } from './commands.ts'
import { lockSupported, release, tryLock } from './lock.ts'

let h: ReturnType<typeof harness>
beforeEach(() => void (h = harness()))
afterEach(() => {
  h.cleanup()
})

const instance = (name: string) => join(h.home, 'instances', name)
const create = (name: string, ...rest: string[]) => h.run(['instance', 'create', name, ...rest])

const pluginName = (name: string) =>
  JSON.parse(
    readFileSync(join(instance(name), 'agents/kurumi/config/.claude-plugin/plugin.json'), 'utf8'),
  ).name

const register = async () => {
  await h.run(['credential', 'add', 'claude', '--kind', 'model'], [tokens.model])
  await h.run(['credential', 'add', 'gh', '--kind', 'github'], [tokens.github])
  await h.run(['credential', 'add', 'slack-app', '--kind', 'slack'], [tokens.app, tokens.bot])
  h.slack.identity.botId = 'B2'
  await h.run(['credential', 'add', 'slack-work', '--kind', 'slack'], [tokens.app, tokens.bot])
}

describe('instance create', () => {
  test('makes the directory, the DB and the default agent', async () => {
    expect((await create('dev')).code).toBe(0)
    expect(existsSync(join(instance('dev'), 'kurumi.db'))).toBe(true)
    expect(readFileSync(join(instance('dev'), 'agents/kurumi/config/CLAUDE.md'), 'utf8')).toBe('')
    expect(pluginName('dev')).toBe('agent')
    expect(existsSync(join(instance('dev'), 'agents/kurumi/instructions.md'))).toBe(false)
    expect((await h.run(['instance', 'show', 'dev'])).out).toContain('agent kurumi')
  })

  test('rejects names that break the rule and names already taken', async () => {
    for (const name of ['Dev', 'a_b', 'a-', 'a--b', '../x'])
      expect((await create(name)).code).toBe(1)
    expect(existsSync(join(h.home, 'instances'))).toBe(false)
    await create('dev')
    expect((await create('dev')).code).toBe(1)
  })

  test('--from copies agents, settings, the agent config and assignments but not Slack, workspaces or sessions', async () => {
    await register()
    await create('prod')
    await h.run([
      'agent',
      'set',
      'prod',
      '--model',
      'opus',
      '--git-name',
      'Kurumi',
      '--git-email',
      'k@example.com',
      '--model-credential',
      'claude',
      '--github-credential',
      'gh',
      '--slack-credential',
      'slack-app',
    ])
    await h.run(['instance', 'set', 'prod', '--slack-user', 'U1'])
    writeFileSync(join(instance('prod'), 'agents/kurumi/config/CLAUDE.md'), 'be nice')
    mkdirSync(join(instance('prod'), 'agents/kurumi/config/skills/greet'), { recursive: true })
    writeFileSync(join(instance('prod'), 'agents/kurumi/config/skills/greet/SKILL.md'), 'hello')
    mkdirSync(join(instance('prod'), 'agents/kurumi/work/repo'), { recursive: true })
    mkdirSync(join(instance('prod'), 'agents/kurumi/home'), { recursive: true })
    mkdirSync(join(instance('prod'), 'agents/kurumi/sessions/s1'), { recursive: true })

    expect((await create('dev', '--from', 'prod')).code).toBe(0)
    const shown = (await h.run(['instance', 'show', 'dev'])).out
    expect(shown).toContain('model: opus')
    expect(shown).toContain('git: Kurumi <k@example.com>')
    expect(shown).toContain('model credential: claude')
    expect(shown).toContain('github credential: gh')
    expect(shown).not.toContain('slack credential:')
    expect(shown).toContain('slack user: -')
    expect(readFileSync(join(instance('dev'), 'agents/kurumi/config/CLAUDE.md'), 'utf8')).toBe(
      'be nice',
    )
    expect(
      readFileSync(join(instance('dev'), 'agents/kurumi/config/skills/greet/SKILL.md'), 'utf8'),
    ).toBe('hello')
    expect(pluginName('dev')).toBe('agent')
    expect(existsSync(join(instance('dev'), 'agents/kurumi/work'))).toBe(false)
    expect(existsSync(join(instance('dev'), 'agents/kurumi/home'))).toBe(false)
    expect(existsSync(join(instance('dev'), 'agents/kurumi/sessions'))).toBe(false)
  })

  test('--from an instance that does not exist creates nothing', async () => {
    expect((await create('dev', '--from', 'nope')).code).toBe(1)
    expect(existsSync(instance('dev'))).toBe(false)
  })
})

describe('agent set and instance set', () => {
  test('changes settings, assignments and the Slack user', async () => {
    await register()
    await create('dev')
    const set = await h.run([
      'agent',
      'set',
      'dev',
      '--model',
      'opus',
      '--model-credential',
      'claude',
    ])
    expect(set.code).toBe(0)
    expect((await h.run(['agent', 'set', 'dev', '--slack-credential', 'slack-app'])).code).toBe(0)
    expect((await h.run(['instance', 'set', 'dev', '--slack-user', 'U1'])).code).toBe(0)
    const shown = (await h.run(['instance', 'show', 'dev'])).out
    expect(shown).toContain('model: opus')
    expect(shown).toContain('model credential: claude')
    expect(shown).toContain('slack credential: slack-app')
    expect(shown).toContain('slack user: U1')
  })

  test('rejects unknown credentials and credentials of the wrong kind', async () => {
    await register()
    await create('dev')
    expect((await h.run(['agent', 'set', 'dev', '--model-credential', 'nope'])).code).toBe(1)
    expect((await h.run(['agent', 'set', 'dev', '--model-credential', 'gh'])).code).toBe(1)
    expect((await h.run(['agent', 'set', 'dev', '--github-credential', 'claude'])).code).toBe(1)
    expect((await h.run(['agent', 'set', 'dev', '--slack-credential', 'claude'])).code).toBe(1)
    const shown = (await h.run(['instance', 'show', 'dev'])).out
    expect(shown).not.toContain('credential:')
  })

  test('--agent adds another agent with its own settings and Slack app', async () => {
    await register()
    await create('dev')
    await h.run(['agent', 'set', 'dev', '--slack-credential', 'slack-app'])
    const added = await h.run([
      'agent',
      'set',
      'dev',
      '--agent',
      'work',
      '--model',
      'sonnet',
      '--slack-credential',
      'slack-work',
    ])
    expect(added).toMatchObject({ code: 0, out: 'updated agent work of dev' })
    const shown = (await h.run(['instance', 'show', 'dev'])).out
    expect(shown).toContain(
      'agent kurumi\n  model: -\n  git: - <->\n  slack credential: slack-app\n',
    )
    expect(shown).toContain(
      'agent work\n  model: sonnet\n  git: - <->\n  slack credential: slack-work\n',
    )
    expect(existsSync(join(instance('dev'), 'agents/work/config/CLAUDE.md'))).toBe(true)
    expect((await h.run(['agent', 'set', 'dev', '--agent', 'Work_2'])).code).toBe(1)
  })

  test('a Slack app belongs to one agent only', async () => {
    await register()
    await create('dev')
    await h.run(['agent', 'set', 'dev', '--slack-credential', 'slack-app'])
    const taken = await h.run([
      'agent',
      'set',
      'dev',
      '--agent',
      'work',
      '--slack-credential',
      'slack-app',
    ])
    expect(taken.code).toBe(1)
    expect(taken.err).toContain('slack-app is already the Slack app of agent kurumi')
    expect((await h.run(['agent', 'set', 'dev', '--slack-credential', 'slack-app'])).code).toBe(0)
    const shown = (await h.run(['instance', 'show', 'dev'])).out
    expect(shown.match(/slack credential: slack-app/g)).toHaveLength(1)
    expect(shown).not.toContain('agent work')
  })
})

test('agent set adds the default agent row when a migrated DB has none', async () => {
  await h.run(['credential', 'add', 'claude', '--kind', 'model'], [tokens.model])
  await create('prod')
  const db = new Database(join(instance('prod'), 'kurumi.db'))
  db.run('delete from agents')
  db.close()
  expect(
    (await h.run(['agent', 'set', 'prod', '--model', 'opus', '--model-credential', 'claude'])).code,
  ).toBe(0)
  expect((await h.run(['instance', 'show', 'prod'])).out).toContain('model: opus')
})

describe('instance list and remove', () => {
  test.skipIf(!lockSupported)('list shows running or stopped by the host lock', async () => {
    await create('dev')
    await create('prod')
    const fd = tryLock(join(instance('prod'), 'host.lock'))!
    expect((await h.run(['instance', 'list'])).out).toBe('dev\tstopped\nprod\trunning')
    release(fd)
    expect((await h.run(['instance', 'list'])).out).toBe('dev\tstopped\nprod\tstopped')
  })

  test.skipIf(!lockSupported)(
    'refuses to remove a running instance and removes a stopped one',
    async () => {
      await create('dev')
      const fd = tryLock(join(instance('dev'), 'host.lock'))!
      expect((await h.run(['instance', 'remove', 'dev'])).code).toBe(1)
      expect(existsSync(instance('dev'))).toBe(true)
      release(fd)
      expect((await h.run(['instance', 'remove', 'dev'])).code).toBe(0)
      expect(existsSync(instance('dev'))).toBe(false)
    },
  )

  test('list ignores files and directories that are not instances and creates no lock in them', async () => {
    await create('dev')
    writeFileSync(join(h.home, 'instances', '.DS_Store'), '')
    mkdirSync(join(h.home, 'instances', 'Not_An_Instance'))
    expect((await h.run(['instance', 'list'])).out).toBe('dev\tstopped')
    expect(existsSync(join(h.home, 'instances', 'Not_An_Instance', 'host.lock'))).toBe(false)
  })

  test('names that break the rule touch nothing outside an instance', async () => {
    await register()
    await create('prod')
    for (const name of ['.', '..', '../..', 'prod/..']) {
      expect((await h.run(['instance', 'remove', name])).code).toBe(1)
      expect((await h.run(['agent', 'set', name, '--model', 'x'])).code).toBe(1)
      expect((await h.run(['instance', 'create', 'copy', '--from', name])).code).toBe(1)
    }
    expect(existsSync(instance('prod'))).toBe(true)
    expect(existsSync(join(h.home, 'credentials.json'))).toBe(true)
    expect(existsSync(join(h.home, 'kurumi.db'))).toBe(false)
  })

  test('an unknown command is a usage error', async () => {
    expect((await h.run(['instance'])).code).toBe(2)
    expect((await h.run([])).code).toBe(2)
  })
})

const manifestOf = (url: string) =>
  JSON.parse(decodeURIComponent(new URL(url).search.split('manifest_json=')[1]!))

describe('slack create-app', () => {
  test('opens the creation screen with the agent manifest filled in and prints the URL', async () => {
    const { code, out } = await h.run([
      'slack',
      'create-app',
      '--agent',
      'work',
      '--name',
      'Kurumi Work',
    ])
    expect(code).toBe(0)
    expect(h.opened).toEqual([out])
    expect(out).toStartWith('https://api.slack.com/apps?new_app=1&manifest_json=')
    const manifest = manifestOf(out)
    expect(manifest.display_information.name).toBe('Kurumi Work')
    expect(manifest.settings.socket_mode_enabled).toBe(true)
    expect(manifest.settings.token_rotation_enabled).toBe(false)
    expect(manifest.settings.app_level_token_rotation_enabled).toBe(false)
    expect(manifest.settings.event_subscriptions.bot_events).toEqual([
      'message.im',
      'message.channels',
      'message.groups',
      'agent_session_stopped',
    ])
    expect(Object.keys(manifest.features.agent_view)).toEqual(['agent_description'])
    expect(manifest.oauth_config.scopes).toEqual({
      bot: [
        'chat:write',
        'im:history',
        'im:read',
        'channels:history',
        'groups:history',
        'channels:read',
        'groups:read',
        'users:read',
        'assistant:write',
      ],
    })
    expect(manifest.features.slash_commands).toBeUndefined()
    expect(manifest.features.app_home.messages_tab_enabled).toBe(true)
    expect(manifest.features.app_home.messages_tab_read_only_enabled).toBe(false)
  })

  test('makes the app of the default agent, named after the agent, by default', async () => {
    await h.run(['slack', 'create-app'])
    const manifest = manifestOf(h.opened[0]!)
    expect(manifest.display_information.name).toBe('kurumi')
  })
})

describe('command table', () => {
  test('every command is in the usage text', async () => {
    const { code, err } = await h.run([])
    expect(code).toBe(2)
    for (const c of Object.values<CommandSpec>(commands))
      if (!c.hidden) expect(err).toContain(`kurumi ${c.words.join(' ')}`)
  })

  test('a missing required option, a bad choice and an unknown option are usage errors', async () => {
    const credential = await h.run(['credential', 'add', 'x'], [tokens.model])
    expect(credential.code).toBe(2)
    expect(credential.err).toContain('--kind is required')
    expect((await h.run(['credential', 'add', 'x', '--kind', 'other'])).code).toBe(2)
    expect((await h.run(['instance', 'set', 'dev'])).code).toBe(2)
    expect((await h.run(['instance', 'list', '--all'])).code).toBe(2)
    expect(h.keychain.entries.size).toBe(0)
  })
})

describe('schema check and kurumi migrate', () => {
  test('a DB made by instance create passes the check', async () => {
    await create('dev')
    expect((await h.run(['instance', 'show', 'dev'])).code).toBe(0)
    expect((await h.run(['migrate'])).out).toBe('migrated dev')
  })

  for (const kind of schemaBreaks)
    test(`a ${kind} migration stops a read command and a write command`, async () => {
      await create('dev')
      breakSchema(join(instance('dev'), 'kurumi.db'), kind)
      const read = await h.run(['instance', 'show', 'dev'])
      expect(read.code).toBe(1)
      expect(read.err).toContain('does not match this code')
      expect(read.err).toContain('kurumi migrate')
      expect((await h.run(['agent', 'set', 'dev', '--model', 'opus'])).code).toBe(1)

      const migrated = await h.run(['migrate'])
      if (kind === 'pending') {
        expect(migrated.code).toBe(0)
        expect((await h.run(['agent', 'set', 'dev', '--model', 'opus'])).code).toBe(0)
        expect((await h.run(['instance', 'show', 'dev'])).out).toContain('model: opus')
      } else {
        expect(migrated.code).toBe(1)
        expect((await h.run(['instance', 'show', 'dev'])).code).toBe(1)
      }
    })

  test('migrate turns the instructions of an instance made before the agent config into its CLAUDE.md', async () => {
    await create('dev')
    const agent = join(instance('dev'), 'agents/kurumi')
    rmSync(join(agent, 'config'), { recursive: true })
    writeFileSync(join(agent, 'instructions.md'), 'be nice')

    expect((await h.run(['migrate'])).code).toBe(0)
    expect(readFileSync(join(agent, 'config/CLAUDE.md'), 'utf8')).toBe('be nice')
    expect(pluginName('dev')).toBe('agent')

    writeFileSync(join(agent, 'config/CLAUDE.md'), 'edited')
    expect((await h.run(['migrate'])).code).toBe(0)
    expect(readFileSync(join(agent, 'config/CLAUDE.md'), 'utf8')).toBe('edited')
  })

  test('migrate is refused from a release and points at kurumi update', async () => {
    const over = { origin: h.releaseOrigin(), homeOverride: h.places.productionHome }
    const refused = await h.run(['migrate'], [], over)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('kurumi update')
  })

  test.skipIf(!lockSupported)(
    'migrate is refused while a host runs and touches no instance',
    async () => {
      await create('dev')
      await create('prod')
      breakSchema(join(instance('dev'), 'kurumi.db'), 'pending')
      const fd = tryLock(join(instance('prod'), 'host.lock'))!
      const refused = await h.run(['migrate'])
      expect(refused.code).toBe(1)
      expect(refused.err).toContain('prod')
      expect((await h.run(['instance', 'show', 'dev'])).code).toBe(1)
      release(fd)
      expect((await h.run(['migrate'])).code).toBe(0)
      expect((await h.run(['instance', 'show', 'dev'])).code).toBe(0)
    },
  )
})

const updateLock = () => join(h.home, 'update.lock')

describe.skipIf(!lockSupported)('update lock', () => {
  test('a write command is refused while an update holds the lock, and read commands pass', async () => {
    await create('dev')
    const fd = tryLock(updateLock())!
    const refused = await h.run(['agent', 'set', 'dev', '--model', 'opus'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('an update is running')
    expect((await h.run(['instance', 'list'])).out).toBe('dev\tstopped')
    expect((await h.run(['instance', 'show', 'dev'])).code).toBe(0)
    release(fd)
    expect((await h.run(['agent', 'set', 'dev', '--model', 'opus'])).code).toBe(0)
  })

  test('a host lock held before its release is written refuses write commands of a release', async () => {
    h.cleanup()
    h = harness('release')
    await create('dev')
    const fd = tryLock(join(instance('dev'), 'host.lock'))!
    const elsewhere = { origin: { ...h.origin, commit: 'b'.repeat(40) } }
    const refused = await h.run(['agent', 'set', 'dev', '--model', 'opus'], [], elsewhere)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('runs release not recorded yet')
    release(fd)
    expect((await h.run(['agent', 'set', 'dev', '--model', 'opus'], [], elsewhere)).code).toBe(0)
  })

  test('the lock cannot be taken exclusively while a write command runs, and can afterwards', async () => {
    await create('dev')
    let reading!: () => void
    let answer!: (values: string[]) => void
    const started = new Promise<void>((r) => (reading = r))
    const finish = new Promise<string[]>((r) => (answer = r))
    const running = h.run(['credential', 'add', 'claude', '--kind', 'model'], [], {
      readValues: () => (reading(), finish),
    })
    await started
    expect(tryLock(updateLock())).toBeUndefined()
    answer([tokens.model])
    expect((await running).code).toBe(0)
    const fd = tryLock(updateLock())
    expect(fd).toBeDefined()
    release(fd!)
  })
})

const setAccessOfC1 = (level: string) =>
  h.run(['access', 'set', 'dev', '--conversation', 'C1', '--access', level])
const listedAccess = async () => (await h.run(['access', 'list', 'dev'])).out

describe('access set', () => {
  test('rejects a DM conversation, whose access is always the user only', async () => {
    await create('dev')
    const dm = await h.run(['access', 'set', 'dev', '--conversation', 'D1', '--access', 'everyone'])
    expect(dm.code).toBe(1)
    expect(dm.err).toContain('DM')
    expect((await h.run(['access', 'list', 'dev'])).out).toBe('')
  })

  test('sets, changes and clears the access of a channel on its conversation, and a cleared channel keeps its row but drops off the list', async () => {
    await create('dev')
    expect((await setAccessOfC1('user')).code).toBe(0)
    expect(await listedAccess()).toBe('kurumi\tC1\tuser')
    expect((await setAccessOfC1('everyone')).code).toBe(0)
    expect(await listedAccess()).toBe('kurumi\tC1\teveryone')
    expect((await setAccessOfC1('none')).code).toBe(0)
    expect(await listedAccess()).toBe('')
    const db = new Database(join(instance('dev'), 'kurumi.db'), { readonly: true })
    expect(db.query('select room, kind, style, access from conversations').all()).toEqual([
      { room: 'C1', kind: 'channel', style: 'threads', access: null },
    ])
    db.close()
  })

  test('lists only the channels, and a DM conversation row is left as it is', async () => {
    await create('dev')
    const db = new Database(join(instance('dev'), 'kurumi.db'))
    db.run(
      "INSERT INTO conversations (channel, agent, room, thread_root, kind, style, access) VALUES ('slack', 'kurumi', 'D1', '', 'dm', 'timeline', 'user')",
    )
    expect((await h.run(['access', 'list', 'dev'])).out).toBe('')
    await h.run(['access', 'set', 'dev', '--conversation', 'C2', '--access', 'user'])
    expect((await h.run(['access', 'list', 'dev'])).out).toBe('kurumi\tC2\tuser')
    expect(db.query('select access from conversations where room = ?').get('D1')).toEqual({
      access: 'user',
    })
    db.close()
  })
})

const setStyleOfC1 = (style: string) =>
  h.run(['style', 'set', 'dev', '--conversation', 'C1', '--style', style])

const seed = (name: string) => {
  const db = new Database(join(instance(name), 'kurumi.db'))
  const conversation = (room: string, threadRoot: string, parent: number | null) =>
    db
      .query<{ id: number }, [string, string, number | null, string | null, string | null]>(
        "INSERT INTO conversations (channel, agent, room, thread_root, parent_id, kind, style, created_by) VALUES ('slack', 'kurumi', ?, ?, ?, 'channel', ?, ?) RETURNING id",
      )
      .get(room, threadRoot, parent, parent ? null : 'threads', parent ? 'mention' : null)!
  const parent = conversation('C1', '', null).id
  const thread = conversation('C1', '1.1', parent).id
  for (const [id, conversationId] of [
    ['s-parent', parent],
    ['s-thread', thread],
  ] as const)
    db.run("INSERT INTO sessions (id, conversation_id, status) VALUES (?, ?, 'active')", [
      id,
      conversationId,
    ])
  return {
    db,
    requests: () =>
      db
        .query(
          'select kind, agent, conversation_id as conversationId, session_id as sessionId, handled_at as handledAt from control_requests order by id',
        )
        .all(),
    parent,
    thread,
  }
}

describe('conversation stop, conversation reset and agent stop', () => {
  test('stop and reset name the conversation, or the thread of it, and reset names the session it ends', async () => {
    await create('dev')
    const { db, requests, parent, thread } = seed('dev')
    expect((await h.run(['conversation', 'stop', 'dev', '--conversation', 'C1'])).code).toBe(0)
    expect(
      (await h.run(['conversation', 'stop', 'dev', '--conversation', 'C1', '--thread', '1.1']))
        .code,
    ).toBe(0)
    expect((await h.run(['conversation', 'reset', 'dev', '--conversation', 'C1'])).code).toBe(0)
    expect(requests()).toEqual([
      { kind: 'stop', agent: 'kurumi', conversationId: parent, sessionId: null, handledAt: null },
      { kind: 'stop', agent: 'kurumi', conversationId: thread, sessionId: null, handledAt: null },
      {
        kind: 'reset',
        agent: 'kurumi',
        conversationId: parent,
        sessionId: 's-parent',
        handledAt: null,
      },
    ])
    db.close()
  })

  test('agent stop names the agent only', async () => {
    await create('dev')
    const { db, requests } = seed('dev')
    expect((await h.run(['agent', 'stop', 'dev'])).code).toBe(0)
    expect(requests()).toEqual([
      { kind: 'stop', agent: 'kurumi', conversationId: null, sessionId: null, handledAt: null },
    ])
    expect((await h.run(['agent', 'stop', 'dev', '--agent', 'nobody'])).code).toBe(1)
    expect(requests()).toHaveLength(1)
    db.close()
  })

  test('an unknown conversation or thread, an unknown agent, and a conversation without a session are refused', async () => {
    await create('dev')
    const { db, requests } = seed('dev')
    db.run('update sessions set status = ?', ['ended'])
    for (const argv of [
      ['conversation', 'stop', 'dev', '--conversation', 'C9'],
      ['conversation', 'stop', 'dev', '--conversation', 'C1', '--thread', '9.9'],
      ['conversation', 'stop', 'dev', '--conversation', 'C1', '--agent', 'nobody'],
      ['conversation', 'reset', 'dev', '--conversation', 'C1'],
    ])
      expect((await h.run(argv)).code).toBe(1)
    expect(requests()).toEqual([])
    db.close()
  })
})

describe('style set', () => {
  test('rejects a DM conversation, whose style is always timeline', async () => {
    await create('dev')
    const dm = await h.run(['style', 'set', 'dev', '--conversation', 'D1', '--style', 'threads'])
    expect(dm.code).toBe(1)
    expect(dm.err).toContain('DM')
    const db = new Database(join(instance('dev'), 'kurumi.db'), { readonly: true })
    expect(db.query('select count(*) as n from conversations').get()).toEqual({ n: 0 })
    db.close()
  })

  test('rejects an unknown style and an unknown agent', async () => {
    await create('dev')
    expect((await setStyleOfC1('stream')).code).toBe(2)
    const unknown = await h.run([
      'style',
      'set',
      'dev',
      '--agent',
      'nobody',
      '--conversation',
      'C1',
      '--style',
      'timeline',
    ])
    expect(unknown.code).toBe(1)
    expect(unknown.err).toContain('nobody')
  })

  test('changes the style of a channel on its conversation and leaves its access, its threads and the DM rows as they are', async () => {
    await create('dev')
    await h.run(['access', 'set', 'dev', '--conversation', 'C1', '--access', 'user'])
    const db = new Database(join(instance('dev'), 'kurumi.db'))
    db.run(
      "INSERT INTO conversations (channel, agent, room, thread_root, parent_id, kind, style, access, joined, created_by) VALUES ('slack', 'kurumi', 'C1', '1.1', 1, 'channel', NULL, NULL, 1, 'mention')",
    )
    db.run(
      "INSERT INTO conversations (channel, agent, room, thread_root, kind, style, access) VALUES ('slack', 'kurumi', 'D1', '', 'dm', 'timeline', 'user')",
    )
    const rows = () =>
      db
        .query('select id, room, thread_root, kind, style, access from conversations order by id')
        .all()

    const out = await setStyleOfC1('timeline')
    expect(out.code).toBe(0)
    expect(out.out).toBe('style of agent kurumi in C1: timeline')
    expect(rows()).toEqual([
      { id: 1, room: 'C1', thread_root: '', kind: 'channel', style: 'timeline', access: 'user' },
      { id: 2, room: 'C1', thread_root: '1.1', kind: 'channel', style: null, access: null },
      { id: 3, room: 'D1', thread_root: '', kind: 'dm', style: 'timeline', access: 'user' },
    ])
    expect((await setStyleOfC1('threads')).code).toBe(0)
    expect(db.query('select style from conversations order by id').all()).toEqual([
      { style: 'threads' },
      { style: null },
      { style: 'timeline' },
    ])
    db.close()
  })

  test('sets the style of a channel that has no row yet, without allowing anyone in it', async () => {
    await create('dev')
    expect((await setStyleOfC1('timeline')).code).toBe(0)
    const db = new Database(join(instance('dev'), 'kurumi.db'), { readonly: true })
    expect(db.query('select room, kind, style, access from conversations').all()).toEqual([
      { room: 'C1', kind: 'channel', style: 'timeline', access: null },
    ])
    expect((await h.run(['access', 'list', 'dev'])).out).toBe('')
    db.close()
  })
})

const agent = () => join(instance('dev'), 'agents/kurumi')

describe('memory backups and memory restore', () => {
  test('restore puts a backup back, keeps the memory before it, and refuses an unknown backup or agent', async () => {
    await create('dev')
    const memory = join(agent(), 'work/memory')
    mkdirSync(memory, { recursive: true })
    writeFileSync(join(memory, 'a.md'), 'old\n')
    expect((await h.run(['memory', 'backups', 'dev'])).out.trim()).toBe('')
    const name = await backupMemory(agent(), 1_000)
    expect((await h.run(['memory', 'backups', 'dev'])).out.trim()).toBe(name)
    writeFileSync(join(memory, 'a.md'), 'new\n')

    expect((await h.run(['memory', 'restore', 'dev', '--backup', name])).code).toBe(0)
    expect(readFileSync(join(memory, 'a.md'), 'utf8')).toBe('old\n')
    const names = (await h.run(['memory', 'backups', 'dev'])).out.trim().split('\n')
    expect(names).toHaveLength(2)
    // 戻す前の Memory も控えられ、そこからまた戻せる。
    const before = names.find((n) => n !== name)!
    expect((await h.run(['memory', 'restore', 'dev', '--backup', before])).code).toBe(0)
    expect(readFileSync(join(memory, 'a.md'), 'utf8')).toBe('new\n')

    expect((await h.run(['memory', 'restore', 'dev', '--backup', 'nope'])).code).toBe(1)
    expect(
      (await h.run(['memory', 'restore', 'dev', '--backup', name, '--agent', 'nobody'])).code,
    ).toBe(1)
  })
})
