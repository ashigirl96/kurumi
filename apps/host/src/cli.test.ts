import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
    ])
    await h.run(['slack', 'connect', 'prod', '--app', 'slack-app', '--user', 'U1'])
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
    expect(shown).toContain('slack: not connected')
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

describe('agent set and slack connect', () => {
  test('changes settings, assignments and the Slack connection', async () => {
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
    expect(
      (await h.run(['slack', 'connect', 'dev', '--app', 'slack-app', '--user', 'U1'])).code,
    ).toBe(0)
    const shown = (await h.run(['instance', 'show', 'dev'])).out
    expect(shown).toContain('model: opus')
    expect(shown).toContain('model credential: claude')
    expect(shown).toContain('slack: slack-app (user U1)')
  })

  test('rejects unknown credentials and credentials of the wrong kind', async () => {
    await register()
    await create('dev')
    expect((await h.run(['agent', 'set', 'dev', '--model-credential', 'nope'])).code).toBe(1)
    expect((await h.run(['agent', 'set', 'dev', '--model-credential', 'gh'])).code).toBe(1)
    expect((await h.run(['agent', 'set', 'dev', '--github-credential', 'claude'])).code).toBe(1)
    expect((await h.run(['slack', 'connect', 'dev', '--app', 'claude', '--user', 'U1'])).code).toBe(
      1,
    )
    const shown = (await h.run(['instance', 'show', 'dev'])).out
    expect(shown).not.toContain('credential:')
    expect(shown).toContain('slack: not connected')
  })

  test('there is no way to add a second agent', async () => {
    await create('dev')
    expect((await h.run(['agent', 'add', 'dev', 'second'])).code).toBe(2)
    expect((await h.run(['agent', 'create', 'dev', 'second'])).code).toBe(2)
    expect((await h.run(['instance', 'show', 'dev'])).out.match(/^agent /gm)).toHaveLength(1)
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
  test('opens the creation screen with the manifest filled in and prints the URL', async () => {
    const { code, out } = await h.run(['slack', 'create-app', '--name', 'Kurumi Dev'])
    expect(code).toBe(0)
    expect(h.opened).toEqual([out])
    expect(out).toStartWith('https://api.slack.com/apps?new_app=1&manifest_json=')
    const manifest = manifestOf(out)
    expect(manifest.display_information.name).toBe('Kurumi Dev')
    expect(manifest.settings.socket_mode_enabled).toBe(true)
    expect(manifest.settings.token_rotation_enabled).toBe(false)
    expect(manifest.settings.event_subscriptions.bot_events).toEqual([
      'message.im',
      'message.channels',
    ])
    expect(manifest.oauth_config.scopes).toEqual({
      bot: ['chat:write', 'im:history', 'im:read', 'channels:history', 'commands'],
    })
    expect(manifest.features.slash_commands.map((c: { command: string }) => c.command)).toEqual([
      '/stop',
      '/new',
    ])
    expect(manifest.features.app_home.messages_tab_enabled).toBe(true)
    expect(manifest.features.app_home.messages_tab_read_only_enabled).toBe(false)
  })

  test('names the app Kurumi by default', async () => {
    await h.run(['slack', 'create-app'])
    expect(manifestOf(h.opened[0]!).display_information.name).toBe('Kurumi')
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
    expect((await h.run(['slack', 'connect', 'dev', '--user', 'U1'])).code).toBe(2)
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
