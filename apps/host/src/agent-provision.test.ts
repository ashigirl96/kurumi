import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  claimConfigLease,
  configLeaseMs,
  openSlackConfig,
  putSlackConfig,
} from '@kurumi/connections/slack-config'
import { z } from 'zod'

import { routeSlack } from './candidate-input.ts'
import { harness, tokens } from './cli-harness.ts'
import { withStoreRun } from './connection-store.ts'
import { openHome } from './home.ts'
import { SlackApiError } from './slack-api.ts'
import { withConfigToken } from './slack-config.ts'
import { createAppSteps, removeSteps, runSteps } from './slack-provision.ts'

let h: ReturnType<typeof harness>
beforeEach(() => void (h = harness()))
afterEach(() => {
  h.cleanup()
})

const setup = async () => {
  await h.run(['connection', 'add', 'claude', '--from', 'anthropic', '--yes'], [tokens.model])
  await h.run(['connection', 'add', 'gh', '--from', 'github', '--yes'], [tokens.github])
  await h.run(['migrate'])
  await h.run([
    'agent',
    'set',
    '--model',
    'opus',
    '--git-name',
    'Kurumi',
    '--git-email',
    'k@example.test',
  ])
  await h.run(['assignment', 'add', 'claude', '--cli', '--allow'])
  await h.run(['assignment', 'add', 'gh', '--cli', '--allow'])
  expect((await h.run(['slack', 'config', 'set'], [h.slack.configToken.access])).code).toBe(0)
}

const apps = () => [...h.slack.apps.values()]
const records = () => {
  const db = new Database(join(h.home, 'connections.db'), { readonly: true })
  try {
    return db.query('SELECT app_id, agent, connection_name FROM slack_apps').all()
  } finally {
    db.close()
  }
}
const shown = async () => (await h.run(['show'])).out
const authOf = async (token: string) =>
  z.looseObject({ ok: z.boolean(), error: z.string().optional() }).parse(
    await (
      await fetch(`${h.slack.apiBase}/auth.test`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      })
    ).json(),
  )
const botTokenIsLive = async (app: { botToken: string }) => (await authOf(app.botToken)).ok
const stopPoints = (steps: readonly unknown[]) =>
  Array.from({ length: steps.length + 1 }, (_, done) => done)

describe('slack config', () => {
  test('stores the token sealed, shows only the workspace, expiry and refresh token, and removes it', async () => {
    await h.run(['migrate'])
    expect((await h.run(['slack', 'config', 'show'])).out).toBe('no Slack App Configuration Token')
    const set = await h.run(['slack', 'config', 'set'], [h.slack.configToken.access])
    expect(set.code).toBe(0)
    expect(set.out).toContain('workspace T1')
    expect(set.out + set.err).not.toContain(h.slack.configToken.access)
    expect((await h.run(['slack', 'config', 'show'])).out).toBe(
      'workspace: T1\nexpires: unknown\nrefresh token: no',
    )
    expect(readFileSync(join(h.home, 'connections.db')).includes(h.slack.configToken.access)).toBe(
      false,
    )
    expect((await h.run(['slack', 'config', 'remove'])).out).toBe(
      'removed the Slack App Configuration Token',
    )
    expect((await h.run(['slack', 'config', 'show'])).out).toBe('no Slack App Configuration Token')
  })

  test('refuses a value of the wrong shape and a token Slack refuses, and stores nothing', async () => {
    await h.run(['migrate'])
    const wrong = await h.run(['slack', 'config', 'set'], ['xoxb-not-a-config-token'])
    expect(wrong.code).toBe(1)
    expect(wrong.err).toContain('must start with xoxe.xoxp-')
    const refused = await h.run(['slack', 'config', 'set'], ['xoxe.xoxp-1-other'])
    expect(refused.err).toContain('Slack refused the token (invalid_auth)')
    expect((await h.run(['slack', 'config', 'show'])).out).toBe('no Slack App Configuration Token')
  })

  test('an expired token with a refresh token is rotated when it is stored, and Kurumi Home owns the new pair', async () => {
    await h.run(['migrate'])
    h.slack.configToken.expired = true
    const set = await h.run(
      ['slack', 'config', 'set'],
      [h.slack.configToken.access, h.slack.configToken.refresh],
    )
    expect(set.code).toBe(0)
    expect(h.slack.configToken.rotations).toBe(1)
    const info = (await h.run(['slack', 'config', 'show'])).out
    expect(info).toContain('refresh token: yes')
    expect(info).not.toContain('expires: unknown')
  })
})

describe('agent create', () => {
  test('copies the model, git identity and model assignment, makes the Slack app, and links it', async () => {
    await setup()
    const created = await h.run(['agent', 'create', 'work'])
    expect(created.code).toBe(0)
    expect(created.out).toContain('created agent work from kurumi')
    expect(apps().map((a) => [a.name, a.deleted, a.appTokens.length])).toEqual([['work', false, 1]])
    const text = await shown()
    expect(text).toContain(
      'agent work\n  model: opus\n  git: Kurumi <k@example.test>\n  schedules by others: 3 each, 30 days\n  slack app: slack-work\n  assignment: claude default: allow cli: api.anthropic.com:443 rules: 0',
    )
    expect(text.split('agent work')[1]).not.toContain('assignment: gh')
    expect(text.split('agent work')[1]).not.toContain('slack-app')
    expect(existsSync(join(h.home, 'agents/work/config/CLAUDE.md'))).toBe(true)
    expect(records()).toEqual([{ app_id: 'A1', agent: 'work', connection_name: 'slack-work' }])
    expect(created.out + created.err).not.toContain(apps()[0]!.botToken)
  })

  test('--no-slack-app makes only the agent, and a missing token says how to add the app later', async () => {
    await setup()
    const plain = await h.run(['agent', 'create', 'plain', '--no-slack-app'])
    expect(plain.code).toBe(0)
    expect(apps()).toEqual([])
    expect(await shown()).not.toContain('slack-plain')
    await h.run(['slack', 'config', 'remove'])
    const noToken = await h.run(['agent', 'create', 'late'])
    expect(noToken.code).toBe(0)
    expect(noToken.out).toContain(
      'kurumi slack config set, then kurumi slack create-app --agent late',
    )
    expect(apps()).toEqual([])
  })

  test('refuses a bad name, an unknown source, a name already taken, and an unreadable icon before touching Slack', async () => {
    await setup()
    expect((await h.run(['agent', 'create', 'Bad_Name'])).err).toContain('invalid agent name')
    expect((await h.run(['agent', 'create', 'work', '--from', 'nobody'])).err).toContain(
      'no agent named nobody',
    )
    await h.run(['agent', 'create', 'plain', '--no-slack-app'])
    expect((await h.run(['agent', 'create', 'plain', '--no-slack-app'])).err).toContain(
      'already exists',
    )
    expect(
      (await h.run(['agent', 'create', 'work', '--icon', join(h.dir, 'missing.png')])).err,
    ).toContain('cannot read the icon')
    expect(h.slack.provisioned).toEqual([])
    expect(await shown()).not.toContain('agent work')
  })

  test('sets the icon, and a failing icon is a warning that leaves the agent made', async () => {
    await setup()
    const png = join(h.dir, 'icon.png')
    writeFileSync(png, Buffer.alloc(2048, 1))
    expect((await h.run(['agent', 'create', 'one', '--icon', png])).out).toContain('set the icon')
    expect(apps()[0]!.icon).toBe(2048)
    h.slack.failNext.set('apps.icon.set', ['not_allowed'])
    const warned = await h.run(['agent', 'create', 'two', '--icon', png])
    expect(warned.code).toBe(0)
    expect(warned.out).toContain(
      'warning: could not set the icon (slack apps.icon.set: not_allowed)',
    )
    expect(apps()[1]!.icon).toBeUndefined()
    expect(await shown()).toContain('slack app: slack-two')
  })

  test('a name that cannot be an agent does not leave a recorded app behind a taken connection name', async () => {
    await setup()
    await h.run(
      ['connection', 'add', 'slack-work', '--from', 'slack-app', '--yes'],
      [tokens.app, tokens.bot],
    )
    const refused = await h.run(['agent', 'create', 'work'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('a connection named slack-work already exists')
    expect(apps()).toEqual([])
    expect(records()).toEqual([])
  })
})

describe('resuming agent create', () => {
  test.each([
    ['apps.manifest.create', 0],
    ['apps.developerInstall', 1],
    ['auth.test', 1],
  ])('after %s fails, the same command continues and makes one app', async (method, left) => {
    await setup()
    h.slack.failNext.set(method, ['ratelimited'])
    const failed = await h.run(['agent', 'create', 'work'])
    expect(failed.code).toBe(1)
    expect(apps()).toHaveLength(left)
    const again = await h.run(['agent', 'create', 'work'])
    expect(again.code).toBe(0)
    expect(apps()).toHaveLength(1)
    expect(records()).toHaveLength(1)
    expect(await shown()).toContain('slack app: slack-work')
    expect((await h.run(['agent', 'create', 'work'])).err).toContain('already exists')
  })

  test('a refusal of the private install API says what to do by hand, keeps the app, and a later run finishes', async () => {
    await setup()
    h.slack.failNext.set('apps.developerInstall', ['unknown_method'])
    const refused = await h.run(['agent', 'create', 'work'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('apps.developerInstall (unknown_method)')
    expect(refused.err).toContain('kurumi slack config remove')
    expect(refused.err).toContain('A1')
    expect(records()).toHaveLength(1)
    expect((await h.run(['agent', 'create', 'work'])).code).toBe(0)
    expect(apps()).toHaveLength(1)
  })

  test('a record whose agent row is gone is not resumed, and finishing the removal makes the name usable again', async () => {
    await setup()
    expect((await h.run(['agent', 'create', 'work'])).code).toBe(0)
    const home = openHome(h.home, h.origin, h.places, 'create')
    await withStoreRun(home, h.places, 'create', (run) =>
      runSteps(
        removeSteps.filter((s) => s.name !== 'record'),
        { deps: { fetch: routeSlack(h.slack.apiBase, fetch) }, home, run, agent: 'work' },
        () => {},
      ),
    )
    expect(records()).toHaveLength(1)
    const refused = await h.run(['agent', 'create', 'work'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('removal that did not finish')
    expect(apps()).toHaveLength(1)
    expect((await h.run(['agent', 'remove', 'work', '--yes'])).code).toBe(0)
    expect(records()).toEqual([])
    expect((await h.run(['agent', 'create', 'work'])).code).toBe(0)
    expect(apps().map((a) => a.deleted)).toEqual([true, false])
  })

  test('a recorded app that Slack no longer has says so instead of failing the install forever', async () => {
    await setup()
    h.slack.failNext.set('apps.developerInstall', ['ratelimited'])
    expect((await h.run(['agent', 'create', 'work'])).code).toBe(1)
    apps()[0]!.deleted = true
    const refused = await h.run(['agent', 'create', 'work'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('no_permission for the app A1')
    expect(refused.err).toContain('kurumi agent remove work')
    expect((await h.run(['agent', 'remove', 'work', '--yes'])).code).toBe(0)
    expect((await h.run(['agent', 'create', 'work'])).code).toBe(0)
    expect(apps().map((a) => a.deleted)).toEqual([true, false])
  })

  test.each(stopPoints(createAppSteps))(
    'stopping after %i steps of the sequence, a run of the command finishes the same state',
    async (done) => {
      await setup()
      await h.run(['agent', 'create', 'work', '--no-slack-app'])
      const home = openHome(h.home, h.origin, h.places, 'create')
      await withStoreRun(home, h.places, 'create', (run) =>
        runSteps(
          createAppSteps.slice(0, done),
          {
            deps: { fetch: routeSlack(h.slack.apiBase, fetch) },
            home,
            run,
            agent: 'work',
            appName: 'work',
            icon: undefined,
          },
          () => {},
        ),
      )
      expect((await h.run(['slack', 'create-app', '--agent', 'work'])).code).toBe(0)
      expect(apps().map((a) => [a.name, a.deleted])).toEqual([['work', false]])
      expect(records()).toHaveLength(1)
      expect(await shown()).toContain('slack app: slack-work')
      expect(await botTokenIsLive(apps()[0]!)).toBe(true)
    },
  )
})

describe('slack create-app', () => {
  test('without a token it still prints the creation URL, as before', async () => {
    await h.run(['migrate'])
    const out = await h.run(['slack', 'create-app', '--agent', 'work', '--name', 'Kurumi Work'])
    expect(out.code).toBe(0)
    expect(out.out).toStartWith('https://api.slack.com/apps?new_app=1&manifest_json=')
    expect(h.opened).toEqual([out.out])
    expect(apps()).toEqual([])
  })

  test('refuses an agent that does not exist, and an agent that already has a Slack app', async () => {
    await setup()
    expect((await h.run(['slack', 'create-app', '--agent', 'ghost'])).err).toContain(
      'no agent named ghost',
    )
    await h.run(
      ['connection', 'add', 'mine', '--from', 'slack-app', '--yes'],
      [tokens.app, tokens.bot],
    )
    await h.run(['agent', 'set', '--slack-app', 'mine'])
    const taken = await h.run(['slack', 'create-app'])
    expect(taken.code).toBe(1)
    expect(taken.err).toContain('already has a Slack app')
    expect(apps()).toEqual([])
  })
})

/** ショートカットと `commands` の scope が入る前の版の app に戻す */
const botEventsOf = (app: { manifest: Record<string, unknown> }): string[] =>
  Object(Object(app.manifest.settings).event_subscriptions).bot_events

const withoutJoinEvent = (app: { manifest: Record<string, unknown> }) => {
  const subscriptions: { bot_events: string[] } = Object(app.manifest.settings).event_subscriptions
  subscriptions.bot_events = subscriptions.bot_events.filter((e) => e !== 'member_joined_channel')
}

const asOldApp = (app: { manifest: Record<string, unknown>; botScopes: string[] }) => {
  withoutJoinEvent(app)
  Reflect.deleteProperty(Object(app.manifest.features), 'shortcuts')
  const scopes: { bot: string[] } = Object(Object(app.manifest.oauth_config).scopes)
  scopes.bot = scopes.bot.filter((scope) => scope !== 'commands')
  app.botScopes = app.botScopes.filter((scope) => scope !== 'commands')
}

const botScopesOf = (app: { manifest: Record<string, unknown> }): string[] =>
  Object(Object(app.manifest.oauth_config).scopes).bot

const shortcutsOf = (app: { manifest: Record<string, unknown> }) =>
  z
    .object({
      features: z.object({
        shortcuts: z.array(z.object({ callback_id: z.string() })).optional(),
      }),
    })
    .parse(app.manifest).features.shortcuts

describe('slack update-app', () => {
  test('adds the create-agent shortcut to an app made before it existed, keeps the rest of its manifest, and a second run changes nothing', async () => {
    await setup()
    expect(
      (await h.run(['slack', 'create-app', '--agent', 'kurumi', '--name', 'Kurumi Work'])).code,
    ).toBe(0)
    const app = apps()[0]!
    // 作った時点でショートカットは入っているので、前の版の app に戻す。
    asOldApp(app)
    expect(shortcutsOf(app)).toBeUndefined()
    expect(botScopesOf(app)).not.toContain('commands')
    const installs = () =>
      h.slack.provisioned.filter((p) => p === 'apps.developerInstall A1').length
    expect(installs()).toBe(1)
    const rest = () =>
      JSON.stringify({
        ...app.manifest,
        features: undefined,
        oauth_config: undefined,
        settings: { ...Object(app.manifest.settings), event_subscriptions: undefined },
      })
    const before = rest()
    const eventsBefore = botEventsOf(app)

    const updated = await h.run(['slack', 'update-app'])
    expect(updated.out).toBe('updated the Slack app A1 of agent kurumi')
    expect(shortcutsOf(app)).toEqual([expect.objectContaining({ callback_id: 'create_agent' })])
    expect(botEventsOf(app)).toEqual([...eventsBefore, 'member_joined_channel'])
    // scope が増えたので入れ直す（bot のトークンは変わらない）。
    expect(botScopesOf(app)).toContain('commands')
    expect(installs()).toBe(2)
    expect(rest()).toBe(before)
    expect(app.name).toBe('Kurumi Work')

    const again = await h.run(['slack', 'update-app', '--agent', 'kurumi'])
    expect(again.out).toBe('the Slack app A1 of agent kurumi is up to date')
    expect(shortcutsOf(app)).toHaveLength(1)
    expect(botEventsOf(app).filter((e) => e === 'member_joined_channel')).toHaveLength(1)
    expect(installs()).toBe(2)
  })

  test('adds the member_joined_channel event to an app that already has the shortcut, without installing it again', async () => {
    await setup()
    expect((await h.run(['agent', 'create', 'kurumi'])).code).toBe(0)
    const app = apps()[0]!
    withoutJoinEvent(app)
    const installs = () =>
      h.slack.provisioned.filter((p) => p === 'apps.developerInstall A1').length
    expect(installs()).toBe(1)

    const updated = await h.run(['slack', 'update-app'])
    expect(updated.out).toBe('updated the Slack app A1 of agent kurumi')
    expect(botEventsOf(app)).toContain('member_joined_channel')
    expect(installs()).toBe(1)
  })

  test('a second run installs an app whose first install failed after its manifest was updated', async () => {
    await setup()
    expect((await h.run(['agent', 'create', 'kurumi'])).code).toBe(0)
    const app = apps()[0]!
    asOldApp(app)
    h.slack.failNext.set('apps.developerInstall', ['ratelimited'])
    const failed = await h.run(['slack', 'update-app'])
    expect(failed.code).toBe(1)
    expect(shortcutsOf(app)).toHaveLength(1)
    expect(app.botScopes).not.toContain('commands')

    const retried = await h.run(['slack', 'update-app'])
    expect(retried.code).toBe(0)
    expect(retried.out).toBe('updated the Slack app A1 of agent kurumi')
    expect(app.botScopes).toContain('commands')
    expect((await h.run(['slack', 'update-app'])).out).toBe(
      'the Slack app A1 of agent kurumi is up to date',
    )
  })

  test('a bot token Slack refuses fails the app at once, and leaves the configuration token unrotated', async () => {
    await setup()
    await h.run(
      ['slack', 'config', 'set'],
      [h.slack.configToken.access, h.slack.configToken.refresh],
    )
    expect((await h.run(['agent', 'create', 'kurumi'])).code).toBe(0)
    asOldApp(apps()[0]!)
    h.slack.failNext.set('auth.test', ['invalid_auth'])
    const failed = await h.run(['slack', 'update-app'])
    expect(failed.code).toBe(1)
    expect(failed.out).toContain('agent kurumi: slack auth.test: invalid_auth')
    expect(h.slack.configToken.rotations).toBe(0)
  })

  test('fails an app whose connection is stopped, since its bot scopes cannot be read, and updates it once resumed', async () => {
    await setup()
    expect((await h.run(['agent', 'create', 'kurumi'])).code).toBe(0)
    const app = apps()[0]!
    asOldApp(app)
    expect((await h.run(['connection', 'stop', 'slack-kurumi'])).code).toBe(0)
    const stopped = await h.run(['slack', 'update-app'])
    expect(stopped.code).toBe(1)
    expect(stopped.out).toContain('the connection slack-kurumi is not usable')
    expect(app.botScopes).not.toContain('commands')

    expect((await h.run(['connection', 'resume', 'slack-kurumi'])).code).toBe(0)
    expect((await h.run(['slack', 'update-app'])).code).toBe(0)
    expect(app.botScopes).toContain('commands')
  })

  test('refuses an agent without a Kurumi-made app, and says which app failed while it updates the others', async () => {
    await setup()
    expect((await h.run(['slack', 'update-app'])).err).toContain('no Slack app made by Kurumi')
    await h.run(['agent', 'create', 'one'])
    await h.run(['agent', 'create', 'two'])
    expect((await h.run(['slack', 'update-app', '--agent', 'ghost'])).err).toContain(
      'agent ghost has no Slack app that Kurumi made',
    )
    for (const app of apps()) asOldApp(app)
    apps()[0]!.deleted = true
    const partial = await h.run(['slack', 'update-app'])
    expect(partial.code).toBe(1)
    expect(partial.out).toContain('agent one: ')
    expect(partial.out).toContain('updated the Slack app A2 of agent two')
    expect(partial.err).toContain('1 of 2 Slack apps were not updated')
    expect(shortcutsOf(apps()[1]!)).toHaveLength(1)
  })

  test('counts an app whose Slack answer is not JSON as failed, and updates the others', async () => {
    await setup()
    await h.run(['agent', 'create', 'one'])
    await h.run(['agent', 'create', 'two'])
    for (const app of apps()) asOldApp(app)
    h.slack.failNext.set('apps.manifest.export', [503])
    const partial = await h.run(['slack', 'update-app'])
    expect(partial.code).toBe(1)
    expect(partial.out).toContain('agent one: slack apps.manifest.export: 503')
    expect(partial.out).toContain('updated the Slack app A2 of agent two')
    expect(partial.err).toContain('1 of 2 Slack apps were not updated')
  })
})

const made = async () => {
  await setup()
  expect((await h.run(['agent', 'create', 'work'])).code).toBe(0)
}

describe('agent remove', () => {
  test('deletes the app Kurumi made, its connection and the agent, keeps the workspace, and the app tokens stop working', async () => {
    await made()
    const app = apps()[0]!
    expect(await botTokenIsLive(app)).toBe(true)
    mkdirSync(join(h.home, 'agents/work'), { recursive: true })
    const removed = await h.run(['agent', 'remove', 'work', '--yes'])
    expect(removed.code).toBe(0)
    expect(removed.out).toContain('deleted the Slack app A1')
    expect(removed.out).toContain(
      `kept the workspace and memory of agent work at ${join(h.home, 'agents/work')}`,
    )
    expect(app.deleted).toBe(true)
    expect(await botTokenIsLive(app)).toBe(false)
    expect(await shown()).not.toContain('agent work')
    expect((await h.run(['connection', 'list'])).out).not.toContain('slack-work')
    expect(records()).toEqual([])
    expect(existsSync(join(h.home, 'agents/work'))).toBe(true)
  })

  test('keeps an app and a connection the user tied to the agent himself', async () => {
    await setup()
    await h.run(['agent', 'create', 'work', '--no-slack-app'])
    await h.run(
      ['connection', 'add', 'mine', '--from', 'slack-app', '--yes'],
      [tokens.app, tokens.bot],
    )
    await h.run(['agent', 'set', '--agent', 'work', '--slack-app', 'mine'])
    const removed = await h.run(['agent', 'remove', 'work', '--yes'])
    expect(removed.code).toBe(0)
    expect(removed.out).toContain('not made by Kurumi')
    expect(h.slack.provisioned).toEqual([])
    expect((await h.run(['connection', 'list'])).out).toContain('mine')
    expect(await shown()).not.toContain('agent work')
  })

  test('refuses the default agent, an unknown agent, and a command without --yes; a recorded app needs the token', async () => {
    await made()
    expect((await h.run(['agent', 'remove', 'kurumi', '--yes'])).err).toContain('cannot be removed')
    expect((await h.run(['agent', 'remove', 'ghost', '--yes'])).err).toContain(
      'no agent named ghost',
    )
    expect((await h.run(['agent', 'remove', 'work'])).code).toBe(2)
    await h.run(['slack', 'config', 'remove'])
    const refused = await h.run(['agent', 'remove', 'work', '--yes'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('kurumi slack config set')
    expect(apps()[0]!.deleted).toBe(false)
    expect(await shown()).toContain('agent work')
  })

  test.each([['apps.manifest.delete']])(
    'after %s fails, the same command removes the rest',
    async (method) => {
      await made()
      h.slack.failNext.set(method, ['ratelimited'])
      expect((await h.run(['agent', 'remove', 'work', '--yes'])).code).toBe(1)
      expect(apps()[0]!.deleted).toBe(false)
      expect((await h.run(['agent', 'remove', 'work', '--yes'])).code).toBe(0)
      expect(apps()[0]!.deleted).toBe(true)
      expect(await shown()).not.toContain('agent work')
      expect(records()).toEqual([])
    },
  )

  test('a token of another workspace neither removes nor resumes an app, and says which workspace it needs', async () => {
    await made()
    h.slack.failNext.set('apps.developerInstall', ['ratelimited'])
    expect((await h.run(['agent', 'create', 'half'])).code).toBe(1)
    h.slack.configToken.teamId = 'T2'
    expect((await h.run(['slack', 'config', 'set'], [h.slack.configToken.access])).code).toBe(0)
    h.slack.failNext.set('apps.manifest.delete', ['no_permission'])
    const refused = await h.run(['agent', 'remove', 'work', '--yes'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('is for workspace T2')
    expect(refused.err).toContain('is in workspace T1')
    expect(apps()[0]!.deleted).toBe(false)
    expect(records()).toHaveLength(2)
    expect(await shown()).toContain('agent work')
    const resumed = await h.run(['agent', 'create', 'half'])
    expect(resumed.code).toBe(1)
    expect(resumed.err).toContain('is for workspace T2')
    expect(h.slack.provisioned.filter((m) => m.startsWith('apps.developerInstall'))).toEqual([
      'apps.developerInstall A1',
    ])
  })

  test('no_permission for an app whose bot token still works stops, and drops nothing', async () => {
    await made()
    h.slack.failNext.set('apps.manifest.delete', ['no_permission'])
    const stopped = await h.run(['agent', 'remove', 'work', '--yes'])
    expect(stopped.code).toBe(1)
    expect(stopped.err).toContain('still works')
    expect(apps()[0]!.deleted).toBe(false)
    expect(records()).toHaveLength(1)
    expect(await shown()).toContain('agent work')
    expect((await h.run(['connection', 'list'])).out).toContain('slack-work')
    expect((await h.run(['agent', 'remove', 'work', '--yes'])).code).toBe(0)
    expect(apps()[0]!.deleted).toBe(true)
  })

  test('removes only the connection the record holds, not a user connection that reuses its name', async () => {
    await made()
    await h.run(['agent', 'set', '--agent', 'work', '--no-slack-app'])
    await h.run(['connection', 'remove', 'slack-work'])
    expect(
      (
        await h.run(
          ['connection', 'add', 'slack-work', '--from', 'slack-app', '--yes'],
          [tokens.app, tokens.bot],
        )
      ).code,
    ).toBe(0)
    const removed = await h.run(['agent', 'remove', 'work', '--yes'])
    expect(removed.code).toBe(0)
    expect(removed.out).not.toContain('removed the connection')
    expect(apps()[0]!.deleted).toBe(true)
    expect((await h.run(['connection', 'list'])).out).toContain('slack-work')
  })

  test.each(stopPoints(removeSteps))(
    'stopping after %i steps of the sequence, a run of the command removes what is left',
    async (done) => {
      await made()
      const home = openHome(h.home, h.origin, h.places, 'create')
      await withStoreRun(home, h.places, 'create', (run) =>
        runSteps(
          removeSteps.slice(0, done),
          { deps: { fetch: routeSlack(h.slack.apiBase, fetch) }, home, run, agent: 'work' },
          () => {},
        ),
      )
      const r = await h.run(['agent', 'remove', 'work', '--yes'])
      expect(r.code).toBe(done === removeSteps.length ? 1 : 0)
      expect(apps().map((a) => a.deleted)).toEqual([true])
      expect(await shown()).not.toContain('agent work')
      expect((await h.run(['connection', 'list'])).out).not.toContain('slack-work')
      expect(records()).toEqual([])
      expect((await h.run(['agent', 'remove', 'work', '--yes'])).err).toContain(
        'no agent named work',
      )
    },
  )
})

const home = () => openHome(h.home, h.origin, h.places, 'create')
const fetchSlack = () => routeSlack(h.slack.apiBase, fetch)

const rotateWhileLeaseIsTaken = async (replace: boolean) => {
  await h.run(['migrate'])
  await h.run(['slack', 'config', 'set'], [h.slack.configToken.access, h.slack.configToken.refresh])
  h.slack.configToken.expired = true
  h.slack.rotateDelayMs.value = 300
  const pending = withStoreRun(home(), h.places, 'open', (run) =>
    withConfigToken(run, fetchSlack(), async (token) => {
      const reply = await authOf(token)
      if (!reply.ok) throw new SlackApiError('auth.test', reply.error ?? '')
      return token
    }),
  ).then(
    (token): { token?: string; error?: unknown } => ({ token }),
    (error: unknown) => ({ error }),
  )
  await Bun.sleep(100)
  await withStoreRun(home(), h.places, 'create', async (run) => {
    const held = await run(openSlackConfig)
    expect(
      await run(claimConfigLease(held!.sealed, new Date(Date.now() + 2 * configLeaseMs))),
    ).toBeDefined()
    if (replace)
      await run(
        putSlackConfig({
          teamId: 'T1',
          accessToken: 'xoxe.xoxp-1-by-hand',
          refreshToken: null,
          expiresAt: null,
        }),
      )
  })
  return {
    outcome: await pending,
    stored: await withStoreRun(home(), h.places, 'open', (run) => run(openSlackConfig)),
  }
}

describe('the configuration token rotation', () => {
  test('an expired token with a refresh token is rotated once, however many calls meet it at the same time', async () => {
    await h.run(['migrate'])
    await h.run(
      ['slack', 'config', 'set'],
      [h.slack.configToken.access, h.slack.configToken.refresh],
    )
    h.slack.configToken.expired = true
    h.slack.rotateDelayMs.value = 100
    const call = () =>
      withStoreRun(home(), h.places, 'open', (run) =>
        withConfigToken(run, fetchSlack(), async (token) => {
          const reply = await authOf(token)
          if (!reply.ok) throw new SlackApiError('auth.test', reply.error ?? '')
          return token
        }),
      )
    const tokensUsed = await Promise.all([call(), call(), call()])
    expect(h.slack.configToken.rotations).toBe(1)
    expect(new Set(tokensUsed)).toEqual(new Set([h.slack.configToken.access]))
    const stored = await withStoreRun(home(), h.places, 'open', (run) => run(openSlackConfig))
    expect(stored?.accessToken).toBe(h.slack.configToken.access)
    expect(stored?.refreshToken).toBe(h.slack.configToken.refresh)
  })

  test('when the lease is taken over during a rotation, the rotated pair is still stored', async () => {
    const { outcome, stored } = await rotateWhileLeaseIsTaken(false)
    expect(outcome).toEqual({ token: h.slack.configToken.access })
    expect(stored?.accessToken).toBe(h.slack.configToken.access)
    expect(stored?.refreshToken).toBe(h.slack.configToken.refresh)
  })

  test('when another run replaced the token during a rotation, the call fails and the replacement stays', async () => {
    const { outcome, stored } = await rotateWhileLeaseIsTaken(true)
    expect(String(outcome.error)).toContain('was not stored')
    expect(stored?.accessToken).toBe('xoxe.xoxp-1-by-hand')
  })

  test('without a refresh token, an expired token says to store a new one', async () => {
    await setup()
    h.slack.configToken.expired = true
    const failed = await h.run(['agent', 'create', 'work'])
    expect(failed.code).toBe(1)
    expect(failed.err).toContain('has no refresh token; run: kurumi slack config set')
    expect(apps()).toEqual([])
  })

  test('a refresh token Slack no longer accepts says to store a new token, and keeps the stored value', async () => {
    await h.run(['migrate'])
    await h.run(
      ['slack', 'config', 'set'],
      [h.slack.configToken.access, h.slack.configToken.refresh],
    )
    h.slack.configToken.expired = true
    h.slack.configToken.refresh = 'xoxe-1-rotated-elsewhere'
    await h.run(['agent', 'create', 'work', '--no-slack-app'])
    const failed = await h.run(['slack', 'create-app', '--agent', 'work'])
    expect(failed.err).toContain('refused to rotate')
    expect(failed.err).toContain('invalid_refresh_token')
    expect(failed.err).toContain('kurumi slack config set')
    expect((await h.run(['slack', 'config', 'show'])).out).toContain('refresh token: yes')
  })

  test('a rotation that fails for another reason says to run the command again, and the next run rotates', async () => {
    await h.run(['migrate'])
    await h.run(
      ['slack', 'config', 'set'],
      [h.slack.configToken.access, h.slack.configToken.refresh],
    )
    h.slack.configToken.expired = true
    await h.run(['agent', 'create', 'work', '--no-slack-app'])
    h.slack.failNext.set('tooling.tokens.rotate', [503])
    const failed = await h.run(['slack', 'create-app', '--agent', 'work'])
    expect(failed.code).toBe(1)
    expect(failed.err).toContain('(503); run the same command again')
    expect(failed.err).not.toContain('run: kurumi slack config set')
    expect((await h.run(['slack', 'create-app', '--agent', 'work'])).code).toBe(0)
    expect(h.slack.configToken.rotations).toBe(1)
  })
})
