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

const create = () => h.run(['migrate'])

const pluginName = () =>
  JSON.parse(readFileSync(join(h.home, 'agents/kurumi/config/.claude-plugin/plugin.json'), 'utf8'))
    .name

const register = async () => {
  await h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  await h.run(['connection', 'add', 'gh', '--from', 'github', '--yes'], [tokens.github])
  await h.run(
    ['connection', 'add', 'slack-app', '--from', 'slack-app', '--yes'],
    [tokens.app, tokens.bot],
  )
  h.slack.identity.botId = 'B2'
  await h.run(
    ['connection', 'add', 'slack-work', '--from', 'slack-app', '--yes'],
    [tokens.app, tokens.bot],
  )
}

describe('migrate on a new home', () => {
  test('makes the DB and the default agent', async () => {
    expect((await create()).code).toBe(0)
    expect(existsSync(join(h.home, 'kurumi.db'))).toBe(true)
    expect(readFileSync(join(h.home, 'agents/kurumi/config/CLAUDE.md'), 'utf8')).toBe('')
    expect(pluginName()).toBe('agent')
    expect(existsSync(join(h.home, 'agents/kurumi/instructions.md'))).toBe(false)
    expect((await h.run(['show'])).out).toContain('agent kurumi')
  })
})

describe('agent set and set', () => {
  test('changes settings, assignments and the Slack user', async () => {
    await register()
    await create()
    const set = await h.run(['agent', 'set', '--model', 'opus'])
    expect(set.code).toBe(0)
    expect((await h.run(['agent', 'set', '--slack-app', 'slack-app'])).code).toBe(0)
    expect((await h.run(['set', '--slack-user', 'U1'])).code).toBe(0)
    const shown = (await h.run(['show'])).out
    expect(shown).toContain('model: opus')
    expect(shown).toContain('slack app: slack-app')
    expect(shown).toContain('slack user: U1')
  })

  test('sets the occurrence slots alone, shows them, and refuses a value that leaves no turn slot for live messages', async () => {
    await register()
    await create()
    expect((await h.run(['show'])).out).toContain('occurrence slots: 2')
    expect((await h.run(['set', '--occurrence-slots', '1'])).code).toBe(0)
    const shown = (await h.run(['show'])).out
    expect(shown).toContain('occurrence slots: 1')
    expect(shown).toContain('slack user: -')
    expect((await h.run(['set', '--occurrence-slots', '-1'])).code).not.toBe(0)
    for (const bad of ['0', '1.5', 'x', '3']) {
      const refused = await h.run(['set', '--occurrence-slots', bad])
      expect(refused.code).toBe(1)
      expect(refused.err).toContain('--occurrence-slots is a whole number from 1 to 2')
    }
    expect((await h.run(['set'])).code).toBe(1)
    expect((await h.run(['show'])).out).toContain('occurrence slots: 1')
  })

  test('rejects unknown credentials and credentials of the wrong kind', async () => {
    await register()
    await create()
    expect((await h.run(['agent', 'set', '--slack-app', 'nope'])).code).toBe(1)
    expect((await h.run(['agent', 'set', '--slack-app', 'claude'])).code).toBe(1)
    expect((await h.run(['agent', 'set', '--model-credential', 'claude'])).code).toBe(2)
    const shown = (await h.run(['show'])).out
    expect(shown).not.toContain('credential:')
  })

  test('--agent adds another agent with its own settings and Slack app', async () => {
    await register()
    await create()
    await h.run(['agent', 'set', '--slack-app', 'slack-app'])
    const added = await h.run([
      'agent',
      'set',
      '--agent',
      'work',
      '--model',
      'sonnet',
      '--slack-app',
      'slack-work',
    ])
    expect(added).toMatchObject({ code: 0, out: 'updated agent work' })
    const shown = (await h.run(['show'])).out
    const others = '  schedules by others: 3 each, 30 days\n'
    expect(shown).toContain(
      `agent kurumi\n  model: -\n  git: - <->\n${others}  slack app: slack-app\n`,
    )
    expect(shown).toContain(
      `agent work\n  model: sonnet\n  git: - <->\n${others}  slack app: slack-work\n`,
    )
    expect(existsSync(join(h.home, 'agents/work/config/CLAUDE.md'))).toBe(true)
    expect((await h.run(['agent', 'set', '--agent', 'Work_2'])).code).toBe(1)
  })

  test('a Slack app belongs to one agent only', async () => {
    await register()
    await create()
    await h.run(['agent', 'set', '--slack-app', 'slack-app'])
    const taken = await h.run(['agent', 'set', '--agent', 'work', '--slack-app', 'slack-app'])
    expect(taken.code).toBe(1)
    expect(taken.err).toContain('slack-app is already the Slack app of agent kurumi')
    expect((await h.run(['agent', 'set', '--slack-app', 'slack-app'])).code).toBe(0)
    const shown = (await h.run(['show'])).out
    expect(shown.match(/slack app: slack-app/g)).toHaveLength(1)
    expect(shown).not.toContain('agent work')
  })
})

describe('taking a Slack app off an agent', () => {
  test('connection remove names the command that frees the app, and --no-slack-app frees it', async () => {
    await register()
    await create()
    await h.run(['agent', 'set', '--agent', 'work', '--slack-app', 'slack-work'])
    const refused = await h.run(['connection', 'remove', 'slack-work'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('kurumi agent set --agent work --no-slack-app')
    const freed = await h.run(['agent', 'set', '--agent', 'work', '--no-slack-app'])
    expect(freed).toMatchObject({ code: 0, out: 'updated agent work' })
    expect((await h.run(['show'])).out).toContain(
      'agent work\n  model: -\n  git: - <->\n  schedules by others: 3 each, 30 days\n  egress',
    )
    expect((await h.run(['connection', 'remove', 'slack-work'])).code).toBe(0)
  })

  test('connection remove names the command that frees an assignment', async () => {
    await register()
    await create()
    await h.run(['assignment', 'add', 'gh'])
    expect((await h.run(['connection', 'remove', 'gh'])).err).toContain(
      'kurumi assignment remove gh --agent kurumi',
    )
  })

  test('refuses --slack-app with --no-slack-app and changes nothing', async () => {
    await register()
    await create()
    await h.run(['agent', 'set', '--slack-app', 'slack-app'])
    const both = await h.run(['agent', 'set', '--slack-app', 'slack-work', '--no-slack-app'])
    expect(both.code).toBe(1)
    expect(both.err).toContain('not both')
    expect((await h.run(['show'])).out).toContain('slack app: slack-app\n')
  })

  test('--no-slack-app refuses an agent that does not exist instead of making it', async () => {
    await create()
    const typo = await h.run(['agent', 'set', '--agent', 'wrok', '--no-slack-app'])
    expect(typo.code).toBe(1)
    expect(typo.err).toContain('no agent named wrok')
    expect((await h.run(['show'])).out).not.toContain('agent wrok')
  })
})

test('agent set adds the default agent row when a migrated DB has none', async () => {
  await create()
  const db = new Database(join(h.home, 'kurumi.db'))
  db.run('delete from agents')
  db.close()
  expect((await h.run(['agent', 'set', '--model', 'opus'])).code).toBe(0)
  expect((await h.run(['show'])).out).toContain('model: opus')
})

describe('show', () => {
  test.skipIf(!lockSupported)('shows running or stopped by the host lock', async () => {
    await create()
    const fd = tryLock(join(h.home, 'host.lock'))!
    expect((await h.run(['show'])).out).toStartWith('host: running')
    release(fd)
    expect((await h.run(['show'])).out).toStartWith('host: stopped')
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
    expect(manifest.settings.is_mcp_enabled).toBe(true)
    expect(manifest.settings.event_subscriptions.bot_events).toEqual([
      'message.im',
      'message.channels',
      'message.groups',
      'agent_session_stopped',
      'member_joined_channel',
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
        'files:read',
        'files:write',
        'commands',
      ],
      user: ['search:read.public', 'channels:history', 'chat:write'],
    })
    expect(manifest.oauth_config.redirect_urls).toEqual(['http://127.0.0.1:53682/callback'])
    expect(manifest.oauth_config.pkce_enabled).toBe(false)
    expect(manifest.features.slash_commands).toBeUndefined()
    expect(manifest.features.shortcuts).toEqual([
      expect.objectContaining({ type: 'global', callback_id: 'create_agent' }),
    ])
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
    const rule = await h.run(['rule', 'add', 'x'])
    expect(rule.code).toBe(2)
    expect(rule.err).toContain('--decision is required')
    expect((await h.run(['connection', 'add', 'x', '--from', 'other'])).code).toBe(2)
    expect((await h.run(['show', '--all'])).code).toBe(2)
  })
})

describe('schema check and kurumi migrate', () => {
  test('a DB made by migrate passes the check', async () => {
    await create()
    expect((await h.run(['show'])).code).toBe(0)
    expect((await h.run(['migrate'])).out).toBe('migrated')
  })

  for (const kind of schemaBreaks)
    test(`a ${kind} migration stops a read command and a write command`, async () => {
      await create()
      breakSchema(join(h.home, 'kurumi.db'), kind)
      const read = await h.run(['show'])
      expect(read.code).toBe(1)
      expect(read.err).toContain('does not match this code')
      expect(read.err).toContain('kurumi migrate')
      expect((await h.run(['agent', 'set', '--model', 'opus'])).code).toBe(1)

      const migrated = await h.run(['migrate'])
      if (kind === 'pending') {
        expect(migrated.code).toBe(0)
        expect((await h.run(['agent', 'set', '--model', 'opus'])).code).toBe(0)
        expect((await h.run(['show'])).out).toContain('model: opus')
      } else {
        expect(migrated.code).toBe(1)
        expect((await h.run(['show'])).code).toBe(1)
      }
    })

  test('migrate turns the instructions of a home made before the agent config into its CLAUDE.md', async () => {
    await create()
    const agent = join(h.home, 'agents/kurumi')
    rmSync(join(agent, 'config'), { recursive: true })
    writeFileSync(join(agent, 'instructions.md'), 'be nice')

    expect((await h.run(['migrate'])).code).toBe(0)
    expect(readFileSync(join(agent, 'config/CLAUDE.md'), 'utf8')).toBe('be nice')
    expect(pluginName()).toBe('agent')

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
    'migrate is refused while the host runs and touches nothing',
    async () => {
      await create()
      breakSchema(join(h.home, 'kurumi.db'), 'pending')
      const fd = tryLock(join(h.home, 'host.lock'))!
      const refused = await h.run(['migrate'])
      expect(refused.code).toBe(1)
      expect(refused.err).toContain('stop the host')
      expect((await h.run(['show'])).code).toBe(1)
      release(fd)
      expect((await h.run(['migrate'])).code).toBe(0)
      expect((await h.run(['show'])).code).toBe(0)
    },
  )
})

const updateLock = () => join(h.home, 'update.lock')

describe.skipIf(!lockSupported)('update lock', () => {
  test('a write command is refused while an update holds the lock, and read commands pass', async () => {
    await create()
    const fd = tryLock(updateLock())!
    const refused = await h.run(['agent', 'set', '--model', 'opus'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('an update is running')
    expect((await h.run(['show'])).out).toStartWith('host: stopped')
    expect((await h.run(['show'])).code).toBe(0)
    release(fd)
    expect((await h.run(['agent', 'set', '--model', 'opus'])).code).toBe(0)
  })

  test('a host lock held before its release is written refuses write commands of a release', async () => {
    h.cleanup()
    h = harness('release')
    await h.createDb()
    const fd = tryLock(join(h.home, 'host.lock'))!
    const elsewhere = { origin: { ...h.origin, commit: 'b'.repeat(40) } }
    const refused = await h.run(['agent', 'set', '--model', 'opus'], [], elsewhere)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('runs release not recorded yet')
    release(fd)
    expect((await h.run(['agent', 'set', '--model', 'opus'], [], elsewhere)).code).toBe(0)
  })

  test('the lock cannot be taken exclusively while a write command runs, and can afterwards', async () => {
    await create()
    let reading!: () => void
    let answer!: (values: string[]) => void
    const started = new Promise<void>((r) => (reading = r))
    const finish = new Promise<string[]>((r) => (answer = r))
    const running = h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [], {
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
  h.run(['access', 'set', '--conversation', 'C1', '--access', level])
const listedAccess = async () => (await h.run(['access', 'list'])).out

describe('access set', () => {
  test('rejects a DM conversation, whose access is always the user only', async () => {
    await create()
    const dm = await h.run(['access', 'set', '--conversation', 'D1', '--access', 'everyone'])
    expect(dm.code).toBe(1)
    expect(dm.err).toContain('DM')
    expect((await h.run(['access', 'list'])).out).toBe('')
  })

  test('sets, changes and clears the access of a channel on its conversation, and a cleared channel keeps its row but drops off the list', async () => {
    await create()
    expect((await setAccessOfC1('user')).code).toBe(0)
    expect(await listedAccess()).toBe('kurumi\tC1\tuser')
    expect((await setAccessOfC1('everyone')).code).toBe(0)
    expect(await listedAccess()).toBe('kurumi\tC1\teveryone')
    expect((await setAccessOfC1('none')).code).toBe(0)
    expect(await listedAccess()).toBe('')
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(db.query('select room, kind, style, access from conversations').all()).toEqual([
      { room: 'C1', kind: 'channel', style: 'threads', access: null },
    ])
    db.close()
  })

  test('lists only the channels, and a DM conversation row is left as it is', async () => {
    await create()
    const db = new Database(join(h.home, 'kurumi.db'))
    db.run(
      "INSERT INTO conversations (channel, agent, room, thread_root, kind, style, access) VALUES ('slack', 'kurumi', 'D1', '', 'dm', 'timeline', 'user')",
    )
    expect((await h.run(['access', 'list'])).out).toBe('')
    await h.run(['access', 'set', '--conversation', 'C2', '--access', 'user'])
    expect((await h.run(['access', 'list'])).out).toBe('kurumi\tC2\tuser')
    expect(db.query('select access from conversations where room = ?').get('D1')).toEqual({
      access: 'user',
    })
    db.close()
  })
})

const setStyleOfC1 = (style: string) =>
  h.run(['style', 'set', '--conversation', 'C1', '--style', style])

const seed = () => {
  const db = new Database(join(h.home, 'kurumi.db'))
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
    await create()
    const { db, requests, parent, thread } = seed()
    expect((await h.run(['conversation', 'stop', '--conversation', 'C1'])).code).toBe(0)
    expect(
      (await h.run(['conversation', 'stop', '--conversation', 'C1', '--thread', '1.1'])).code,
    ).toBe(0)
    expect((await h.run(['conversation', 'reset', '--conversation', 'C1'])).code).toBe(0)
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
    await create()
    const { db, requests } = seed()
    expect((await h.run(['agent', 'stop'])).code).toBe(0)
    expect(requests()).toEqual([
      { kind: 'stop', agent: 'kurumi', conversationId: null, sessionId: null, handledAt: null },
    ])
    expect((await h.run(['agent', 'stop', '--agent', 'nobody'])).code).toBe(1)
    expect(requests()).toHaveLength(1)
    db.close()
  })

  test('an unknown conversation or thread, an unknown agent, and a conversation without a session are refused', async () => {
    await create()
    const { db, requests } = seed()
    db.run('update sessions set status = ?', ['ended'])
    for (const argv of [
      ['conversation', 'stop', '--conversation', 'C9'],
      ['conversation', 'stop', '--conversation', 'C1', '--thread', '9.9'],
      ['conversation', 'stop', '--conversation', 'C1', '--agent', 'nobody'],
      ['conversation', 'reset', '--conversation', 'C1'],
    ])
      expect((await h.run(argv)).code).toBe(1)
    expect(requests()).toEqual([])
    db.close()
  })
})

describe('style set', () => {
  test('sets the style of a DM on its conversation, which only the user may use', async () => {
    await create()
    const out = await h.run(['style', 'set', '--conversation', 'D1', '--style', 'timeline'])
    expect(out.code).toBe(0)
    expect(out.out).toBe('style of agent kurumi in D1: timeline')
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(db.query('select room, kind, style, access from conversations').all()).toEqual([
      { room: 'D1', kind: 'dm', style: 'timeline', access: 'user' },
    ])
    db.close()
    expect((await h.run(['style', 'set', '--conversation', 'D1', '--style', 'threads'])).code).toBe(
      0,
    )
    const after = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(after.query('select style, access from conversations').all()).toEqual([
      { style: 'threads', access: 'user' },
    ])
    after.close()
  })

  test('rejects an unknown style and an unknown agent', async () => {
    await create()
    expect((await setStyleOfC1('stream')).code).toBe(2)
    const unknown = await h.run([
      'style',
      'set',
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
    await create()
    await h.run(['access', 'set', '--conversation', 'C1', '--access', 'user'])
    const db = new Database(join(h.home, 'kurumi.db'))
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
    await create()
    expect((await setStyleOfC1('timeline')).code).toBe(0)
    const db = new Database(join(h.home, 'kurumi.db'), { readonly: true })
    expect(db.query('select room, kind, style, access from conversations').all()).toEqual([
      { room: 'C1', kind: 'channel', style: 'timeline', access: null },
    ])
    expect((await h.run(['access', 'list'])).out).toBe('')
    db.close()
  })
})

const agent = () => join(h.home, 'agents/kurumi')

describe('memory backups and memory restore', () => {
  test('restore puts a backup back, keeps the memory before it, and refuses an unknown backup or agent', async () => {
    await create()
    const memory = join(agent(), 'work/memory')
    mkdirSync(memory, { recursive: true })
    writeFileSync(join(memory, 'a.md'), 'old\n')
    expect((await h.run(['memory', 'backups'])).out.trim()).toBe('')
    const name = await backupMemory(agent(), 1_000)
    expect((await h.run(['memory', 'backups'])).out.trim()).toBe(name)
    writeFileSync(join(memory, 'a.md'), 'new\n')

    expect((await h.run(['memory', 'restore', '--backup', name])).code).toBe(0)
    expect(readFileSync(join(memory, 'a.md'), 'utf8')).toBe('old\n')
    const names = (await h.run(['memory', 'backups'])).out.trim().split('\n')
    expect(names).toHaveLength(2)
    // 戻す前の Memory も控えられ、そこからまた戻せる。
    const before = names.find((n) => n !== name)!
    expect((await h.run(['memory', 'restore', '--backup', before])).code).toBe(0)
    expect(readFileSync(join(memory, 'a.md'), 'utf8')).toBe('new\n')

    expect((await h.run(['memory', 'restore', '--backup', 'nope'])).code).toBe(1)
    expect((await h.run(['memory', 'restore', '--backup', name, '--agent', 'nobody'])).code).toBe(1)
  })
})
