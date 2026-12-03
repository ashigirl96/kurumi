import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { listConnections, readCredential } from '@kurumi/connections/store'
import type { VerifyFetch } from '@kurumi/connections/verify'

import { fakeWorktree, harness, tokens } from './cli-harness.ts'
import { withStore } from './connection-store.ts'
import { type KurumiHome } from './home.ts'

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

const legacy = async () => {
  const ledger = [
    { id: crypto.randomUUID(), name: 'claude', kind: 'model' },
    { id: crypto.randomUUID(), name: 'gh', kind: 'github' },
    { id: crypto.randomUUID(), name: 'app', kind: 'slack', teamId: 'T1', botId: 'B1' },
  ].map((r) => ({ ...r, createdAt: '2026-01-01', updatedAt: '2026-01-01' }))
  await h.run(['instance', 'create', 'dev'])
  writeFileSync(
    join(h.home, 'credentials.json'),
    JSON.stringify({ version: 1, credentials: ledger }),
  )
  const id = (name: string) => ledger.find((r) => r.name === name)!.id
  // `kurumi migrate` が古い割り当てから作る行と同じ
  const db = new Database(join(h.home, 'instances/dev/kurumi.db'))
  for (const name of ['claude', 'gh'])
    db.run("INSERT INTO assignments VALUES ('kurumi', ?, 'allow')", [id(name)])
  db.run("INSERT INTO channels VALUES ('kurumi', ?)", [id('app')])
  db.close()
  return id
}

const values = [tokens.model, tokens.github, tokens.app, tokens.bot]

describe('connection import', () => {
  test('makes the Connections with the same ids and names, routes them, and a second run changes and asks nothing', async () => {
    const id = await legacy()
    const ledgerBefore = readFileSync(join(h.home, 'credentials.json'), 'utf8')
    const first = await h.run(['connection', 'import'], values)
    expect(first.code).toBe(0)
    expect(first.out).toContain('imported claude')
    expect(first.out + first.err).not.toContain(tokens.github)
    const all = await connections()
    expect(all.map((c) => [c.id, c.name, c.model, c.account])).toEqual(
      [
        [id('app'), 'app', false, 'T1-B1'],
        [id('claude'), 'claude', true, null],
        [id('gh'), 'gh', false, 'octocat'],
      ].toSorted((a, b) => String(a[1]).localeCompare(String(b[1]))),
    )
    expect(await valueOf(id('claude'))).toEqual({ value: tokens.model })
    expect(await valueOf(id('app'))).toEqual({ appToken: tokens.app, botToken: tokens.bot })
    expect(all.find((c) => c.name === 'app')?.routes).toEqual({})
    const listed = (await h.run(['assignment', 'list', 'dev'])).out
    expect(listed).toContain('kurumi\tclaude\tallow\tapi.anthropic.com:443')
    expect(listed).toContain('kurumi\tgh\tallow\tapi.github.com:443,github.com:443')

    const again = await h.run(['connection', 'import'], [], {
      readValues: async () => {
        throw new Error('asked again')
      },
    })
    expect(again).toMatchObject({ code: 0, out: 'nothing to import' })
    expect((await connections()).length).toBe(3)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toBe(listed)
    expect(readFileSync(join(h.home, 'credentials.json'), 'utf8')).toBe(ledgerBefore)
  })

  test('a value the provider refuses imports nothing, and a later run imports both', async () => {
    await legacy()
    const refused = await h.run(
      ['connection', 'import'],
      [tokens.model, 'github_pat_unknown', tokens.app, tokens.bot],
    )
    expect(refused.code).toBe(1)
    expect(await connections()).toEqual([])
    await h.run(['connection', 'import'], values)
    expect((await connections()).length).toBe(3)
  })

  test('tokens of another Slack app than the ledger records import nothing', async () => {
    await legacy()
    h.slack.identity.botId = 'B9'
    const r = await h.run(['connection', 'import'], values)
    expect(r.code).toBe(1)
    expect(r.err).toContain('different Slack app')
    expect(await connections()).toEqual([])
  })

  test('a route the Assignment lost is added again, and the Default Decision the user set is kept', async () => {
    const id = await legacy()
    await h.run(['connection', 'import'], values)
    expect((await h.run(['assignment', 'remove', 'dev', 'gh', '--cli'])).code).toBe(0)
    const db = new Database(join(h.home, 'instances/dev/kurumi.db'))
    db.run("UPDATE assignments SET default_decision = 'ask' WHERE connection_id = ?", [id('gh')])
    db.close()
    const r = await h.run(['connection', 'import'])
    expect(r.out).toContain('routed gh to agent kurumi of dev')
    expect((await h.run(['assignment', 'list', 'dev'])).out).toContain(
      'kurumi\tgh\task\tapi.github.com:443,github.com:443',
    )
  })

  test('a Connection that already has the name of a credential blocks the import', async () => {
    await legacy()
    await h.run(['connection', 'add', 'claude', '--destination', 'a.test'])
    const r = await h.run(['connection', 'import'], values)
    expect(r.code).toBe(1)
    expect(r.err).toContain('a connection named claude already exists')
    expect((await connections()).length).toBe(1)
  })

  test('with nothing assigned it says so', async () => {
    await h.run(['instance', 'create', 'dev'])
    expect(await h.run(['connection', 'import'])).toMatchObject({
      code: 0,
      out: 'nothing to import',
    })
  })
})
