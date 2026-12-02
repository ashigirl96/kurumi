import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { listConnections, readCredential } from '@kurumi/connections/store'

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

const legacy = async () => {
  await h.run(['credential', 'add', 'claude', '--kind', 'model'], [tokens.model])
  await h.run(['credential', 'add', 'gh', '--kind', 'github'], [tokens.github])
  await h.run(['instance', 'create', 'dev'])
  const ledger: { id: string; name: string }[] = JSON.parse(
    readFileSync(join(h.home, 'credentials.json'), 'utf8'),
  ).credentials
  const id = (name: string) => ledger.find((r) => r.name === name)!.id
  // `kurumi migrate` が古い割り当てから作る行と同じ
  const db = new Database(join(h.home, 'instances/dev/kurumi.db'))
  for (const [purpose, name] of [
    ['model', 'claude'],
    ['github', 'gh'],
  ] as const) {
    db.run('INSERT INTO agent_credentials VALUES (?, ?, ?)', ['kurumi', purpose, id(name)])
    db.run("INSERT INTO assignments VALUES ('kurumi', ?, 'allow')", [id(name)])
  }
  db.close()
  return id
}

describe('connection import', () => {
  test('makes the Connections with the same ids and names, routes them, and a second run changes and asks nothing', async () => {
    const id = await legacy()
    const ledgerBefore = readFileSync(join(h.home, 'credentials.json'), 'utf8')
    const keychainBefore = JSON.stringify([...h.keychain.entries])
    const first = await h.run(['connection', 'import'], [tokens.model, tokens.github])
    expect(first.code).toBe(0)
    expect(first.out).toContain('imported claude')
    expect(first.out + first.err).not.toContain(tokens.github)
    const all = await connections()
    expect(all.map((c) => [c.id, c.name, c.model, c.account])).toEqual([
      [id('claude'), 'claude', true, null],
      [id('gh'), 'gh', false, 'octocat'],
    ])
    expect(await valueOf(id('claude'))).toEqual({ value: tokens.model })
    const listed = (await h.run(['assignment', 'list', 'dev'])).out
    expect(listed).toContain('kurumi\tclaude\tallow\tapi.anthropic.com:443')
    expect(listed).toContain('kurumi\tgh\tallow\tapi.github.com:443,github.com:443')

    const again = await h.run(['connection', 'import'], [], {
      readValues: async () => {
        throw new Error('asked again')
      },
    })
    expect(again).toMatchObject({ code: 0, out: 'nothing to import' })
    expect((await connections()).length).toBe(2)
    expect((await h.run(['assignment', 'list', 'dev'])).out).toBe(listed)
    expect(readFileSync(join(h.home, 'credentials.json'), 'utf8')).toBe(ledgerBefore)
    expect(JSON.stringify([...h.keychain.entries])).toBe(keychainBefore)
  })

  test('a value the provider refuses imports nothing, and a later run imports both', async () => {
    await legacy()
    const refused = await h.run(['connection', 'import'], [tokens.model, 'github_pat_unknown'])
    expect(refused.code).toBe(1)
    expect(await connections()).toEqual([])
    await h.run(['connection', 'import'], [tokens.model, tokens.github])
    expect((await connections()).length).toBe(2)
  })

  test('a route the Assignment lost is added again, and the Default Decision the user set is kept', async () => {
    const id = await legacy()
    await h.run(['connection', 'import'], [tokens.model, tokens.github])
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
    const r = await h.run(['connection', 'import'], [tokens.model, tokens.github])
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
