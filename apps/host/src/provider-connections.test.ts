import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { listConnections, readCredential } from '@kurumi/connections/store'
import type { VerifyFetch } from '@kurumi/connections/verify'
import { withStore } from '@kurumi/home/connection-store'
import { type KurumiHome } from '@kurumi/home/home'

import { fakeWorktree, harness, tokens } from './cli-harness.ts'

let h: ReturnType<typeof harness>
beforeEach(() => void (h = harness()))
afterEach(() => h.cleanup())

const homeOf = (): KurumiHome => ({
  path: h.home,
  id: JSON.parse(readFileSync(join(h.home, 'home.json'), 'utf8')).id,
  owner: { kind: 'worktree', worktree: fakeWorktree },
})
const storeFile = () => join(h.home, 'connections.db')
const connections = () => withStore(homeOf(), h.places, 'open', listConnections)
const valueOf = (id: string) => withStore(homeOf(), h.places, 'open', readCredential(id))
const addFrom = (name: string, candidate: string, value: string) =>
  h.run(['connection', 'add', name, '--from', candidate, '--yes'], [value])

describe('connection add --from', () => {
  test('a GitHub value is checked with the provider, and the account it answered is kept', async () => {
    const r = await addFrom('gh', 'github', tokens.github)
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain(tokens.github)
    expect(r.out).toContain('api.github.com:443')
    expect(h.provider.calls).toEqual([
      { url: 'https://api.github.com/user', authorization: `Bearer ${tokens.github}` },
    ])
    const [gh] = await connections()
    expect(gh).toMatchObject({
      name: 'gh',
      service: 'github',
      account: 'octocat',
      model: false,
      state: 'usable',
    })
    expect(gh?.routes.cli?.destinations.map((d) => d.host)).toEqual([
      'github.com',
      'api.github.com',
    ])
    expect(await valueOf(gh!.id)).toEqual({ value: tokens.github })
  })

  test('a value the provider refuses, or one with the wrong prefix, writes nothing', async () => {
    const refused = await addFrom('gh', 'github', 'github_pat_not_known_to_the_provider')
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('rejected the credential')
    expect((await addFrom('gh', 'github', 'ghp_classic')).code).toBe(1)
    expect((await addFrom('claude', 'anthropic', 'sk-ant-api-wrong')).code).toBe(1)
    expect((await addFrom('gh', 'github', '')).code).toBe(1)
    expect(existsSync(storeFile())).toBe(false)
  })

  test('the model API candidate has no check with the provider and records no account', async () => {
    expect((await addFrom('claude', 'anthropic', tokens.model)).code).toBe(0)
    expect(h.provider.calls).toEqual([])
    expect((await connections())[0]).toMatchObject({
      name: 'claude',
      service: 'anthropic',
      account: null,
      model: true,
    })
  })

  test('without a terminal it needs --yes, with one it asks, and it shows what it will send where', async () => {
    const without = await h.run(['connection', 'add', 'gh', '--from', 'github'], [tokens.github])
    expect(without.code).toBe(1)
    expect(without.err).toContain('--yes')
    expect(without.out).toContain('destination github.com:443  basic auth as x-access-token')
    const asked: string[] = []
    const no = await h.run(['connection', 'add', 'gh', '--from', 'github'], [tokens.github], {
      confirm: async (q) => (asked.push(q), false),
    })
    expect(no.code).toBe(1)
    expect(existsSync(storeFile())).toBe(false)
    const yes = await h.run(['connection', 'add', 'gh', '--from', 'github'], [tokens.github], {
      confirm: async () => true,
    })
    expect(yes.code).toBe(0)
    expect(asked).toHaveLength(1)
  })

  test('--from cannot be mixed with a hand-written destination, and --yes goes with --from', async () => {
    const mixed = await h.run(
      ['connection', 'add', 'x', '--from', 'github', '--destination', 'api.example.test', '--yes'],
      [tokens.github],
    )
    expect(mixed.code).toBe(1)
    expect((await h.run(['connection', 'add', 'x', '--destination', 'a.test', '--yes'])).code).toBe(
      1,
    )
    expect((await h.run(['connection', 'add', 'x', '--from', 'nothing'])).code).toBe(2)
  })
})

describe('connection replace with a check', () => {
  const second = 'github_pat_second_token_value'

  test('a value of the same account is accepted, and it is used from the next read', async () => {
    await addFrom('gh', 'github', tokens.github)
    h.provider.accounts.set(second, 'octocat')
    const r = await h.run(['connection', 'replace', 'gh'], [second])
    expect(r.code).toBe(0)
    const [gh] = await connections()
    expect(await valueOf(gh!.id)).toEqual({ value: second })
    expect(gh?.account).toBe('octocat')
  })

  test('a value of another account, and one the provider refuses, are refused and change nothing', async () => {
    await addFrom('gh', 'github', tokens.github)
    h.provider.accounts.set(second, 'someone-else')
    const other = await h.run(['connection', 'replace', 'gh'], [second])
    expect(other.code).toBe(1)
    expect(other.err).toContain('different account')
    const refused = await h.run(['connection', 'replace', 'gh'], ['github_pat_unknown'])
    expect(refused.code).toBe(1)
    const [gh] = await connections()
    expect(await valueOf(gh!.id)).toEqual({ value: tokens.github })
    expect(gh?.account).toBe('octocat')
  })

  test('a Connection with no check can be replaced by any value', async () => {
    await addFrom('claude', 'anthropic', tokens.model)
    expect((await h.run(['connection', 'replace', 'claude'], ['sk-ant-oat01-other'])).code).toBe(0)
    expect(await valueOf((await connections())[0]!.id)).toEqual({ value: 'sk-ant-oat01-other' })
  })
})

const addApp = (name: string, values: readonly string[] = [tokens.app, tokens.bot]) =>
  h.run(['connection', 'add', name, '--from', 'slack-app', '--yes'], values)

const refuse = (path: string) => async (url: string, init: Parameters<VerifyFetch>[1]) =>
  url.endsWith(path)
    ? Response.json({ ok: false, error: 'invalid_auth' })
    : fetch(url.replace('https://slack.com/api', h.slack.apiBase), init)

describe('a Slack app Connection', () => {
  test('both tokens are checked with Slack, kept sealed, and the app is told from the answer; no Route carries it', async () => {
    const r = await addApp('app')
    expect(r.code).toBe(0)
    expect(r.out + r.err).not.toContain(tokens.app)
    expect(r.out + r.err).not.toContain(tokens.bot)
    const [app] = await connections()
    expect(app).toMatchObject({ name: 'app', service: 'slack', account: 'T1-B1', routes: {} })
    expect(await valueOf(app!.id)).toEqual({ appToken: tokens.app, botToken: tokens.bot })
  })

  test('an empty value, a value with the wrong prefix, and one Slack refuses write nothing', async () => {
    expect((await addApp('app', [tokens.app, ''])).code).toBe(1)
    expect((await addApp('app', [tokens.bot, tokens.app])).code).toBe(1)
    for (const path of ['/auth.test', '/apps.connections.open']) {
      const r = await h.run(
        ['connection', 'add', 'app', '--from', 'slack-app', '--yes'],
        [tokens.app, tokens.bot],
        {
          fetch: refuse(path),
        },
      )
      expect(r.code).toBe(1)
      expect(r.err).toContain('did not accept the credential')
    }
    expect(existsSync(storeFile())).toBe(false)
  })

  test('the same Slack app is refused under a second name, and another app is accepted', async () => {
    expect((await addApp('app')).code).toBe(0)
    const twice = await addApp('again')
    expect(twice.code).toBe(1)
    expect(twice.err).toContain('already registered as app')
    h.slack.identity.botId = 'B2'
    expect((await addApp('work')).code).toBe(0)
    expect((await connections()).map((c) => c.name)).toEqual(['app', 'work'])
  })

  test('replacing keeps the app: the same app is used from the next read, another app is refused', async () => {
    await addApp('app')
    const [app] = await connections()
    const next = ['xapp-2-new', 'xoxb-2-new']
    expect((await h.run(['connection', 'replace', 'app'], next)).code).toBe(0)
    expect(await valueOf(app!.id)).toEqual({ appToken: next[0]!, botToken: next[1]! })
    h.slack.identity.botId = 'B9'
    const other = await h.run(['connection', 'replace', 'app'], [tokens.app, tokens.bot])
    expect(other.code).toBe(1)
    expect(other.err).toContain('different account')
    expect(await valueOf(app!.id)).toEqual({ appToken: next[0]!, botToken: next[1]! })
  })
})
