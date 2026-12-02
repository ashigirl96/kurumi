import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { breakSchema, failingOn, harness, tokens } from '../cli-harness.ts'
import { lockSupported } from '../lock.ts'
import { locked, readLedger } from './ledger.ts'

let h: ReturnType<typeof harness>
beforeEach(() => void (h = harness()))
afterEach(() => h.cleanup())

const slackValues = [tokens.app, tokens.bot]
const addSlack = (name: string) =>
  h.run(['credential', 'add', name, '--kind', 'slack'], slackValues)
const addModel = (name: string) =>
  h.run(['credential', 'add', name, '--kind', 'model'], [tokens.model])

// `agent set` は、モデルと GitHub の Credential を割り当てなくなった。古い割り当ては、DB の行として残る。
const assignLegacy = (instance: string, purpose: 'model' | 'github', name: string) => {
  const id = readLedger(h.home).find((r) => r.name === name)!.id
  const db = new Database(join(h.home, 'instances', instance, 'kurumi.db'))
  db.run('INSERT INTO agent_credentials VALUES (?, ?, ?)', ['kurumi', purpose, id])
  db.close()
}

describe('credential add', () => {
  test('registers all three kinds and never prints a value', async () => {
    const results = [
      await addModel('claude'),
      await h.run(
        ['credential', 'add', 'gh', '--kind', 'github', '--expires', '2027-02-26'],
        [tokens.github],
      ),
      await addSlack('slack-app'),
    ]
    expect(results.map((r) => r.code)).toEqual([0, 0, 0])
    const shown = results.map((r) => r.out + r.err).join('\n')
    for (const secret of Object.values(tokens)) expect(shown).not.toContain(secret)
    const records = readLedger(h.home)
    expect(records.map((r) => [r.name, r.kind])).toEqual([
      ['claude', 'model'],
      ['gh', 'github'],
      ['slack-app', 'slack'],
    ])
    expect(JSON.parse(h.keychain.entries.get(records[2]!.id)!)).toEqual({
      appToken: tokens.app,
      botToken: tokens.bot,
    })
  })

  test('rejects empty values and values with the wrong prefix', async () => {
    const bad: [string, string[]][] = [
      ['model', ['']],
      ['model', ['   ']],
      ['model', ['sk-ant-api-wrong']],
      ['github', ['ghp_classic']],
      ['slack', [tokens.app, '']],
      ['slack', [tokens.bot, tokens.app]],
    ]
    for (const [kind, values] of bad) {
      const r = await h.run(['credential', 'add', 'x', '--kind', kind], values)
      expect(r.code).toBe(1)
    }
    expect(readLedger(h.home)).toEqual([])
    expect(h.keychain.entries.size).toBe(0)
  })

  test('does not accept a value as an argument', async () => {
    const r = await h.run(['credential', 'add', 'x', '--kind', 'model', tokens.model])
    expect(r.code).toBe(2)
  })

  test('rejects a name that is already taken', async () => {
    await addModel('claude')
    expect((await addModel('claude')).code).toBe(1)
    expect(readLedger(h.home)).toHaveLength(1)
  })
})

describe('credential list', () => {
  test('shows name, kind, dates and expiry, never a value, and flags a missing value', async () => {
    await h.run(
      ['credential', 'add', 'claude', '--kind', 'model', '--expires', '2027-01-02'],
      [tokens.model],
    )
    await addSlack('slack-app')
    const [claude] = readLedger(h.home)
    h.keychain.entries.delete(claude!.id)
    const { out } = await h.run(['credential', 'list'])
    const [first, second] = out.split('\n').map((l) => l.split('\t'))
    expect(first).toEqual([
      'claude',
      'model',
      expect.any(String),
      expect.any(String),
      '2027-01-02',
      'missing',
    ])
    expect(second).toEqual([
      'slack-app',
      'slack',
      expect.any(String),
      expect.any(String),
      '-',
      'ok',
    ])
    for (const secret of Object.values(tokens)) expect(out).not.toContain(secret)
  })
})

describe('credential replace', () => {
  test('keeps id and name and moves updatedAt', async () => {
    await addModel('claude')
    const [before] = readLedger(h.home)
    await Bun.sleep(5)
    const r = await h.run(['credential', 'replace', 'claude'], ['sk-ant-oat01-new'])
    expect(r.code).toBe(0)
    const [after] = readLedger(h.home)
    expect([after!.id, after!.name, after!.createdAt]).toEqual([
      before!.id,
      before!.name,
      before!.createdAt,
    ])
    expect(after!.updatedAt).not.toBe(before!.updatedAt)
    expect(h.keychain.entries.get(after!.id)).toBe('sk-ant-oat01-new')
  })

  test('rejects tokens of a different Slack app', async () => {
    await addSlack('slack-app')
    const [before] = readLedger(h.home)
    h.slack.identity.teamId = 'T2'
    expect((await h.run(['credential', 'replace', 'slack-app'], slackValues)).code).toBe(1)
    h.slack.identity.teamId = 'T1'
    h.slack.identity.botId = 'B2'
    expect((await h.run(['credential', 'replace', 'slack-app'], slackValues)).code).toBe(1)
    expect(readLedger(h.home)).toEqual([before!])
  })
})

describe('slack app', () => {
  test('the same team and bot under another name is rejected', async () => {
    await addSlack('one')
    expect((await addSlack('two')).code).toBe(1)
    expect(readLedger(h.home).map((r) => r.name)).toEqual(['one'])
    h.slack.identity.botId = 'B2'
    expect((await addSlack('two')).code).toBe(0)
  })

  test('registering and replacing never open the Socket Mode connection', async () => {
    await addSlack('one')
    await h.run(['credential', 'replace', 'one'], slackValues)
    expect(h.slack.connections()).toBe(0)
  })

  test('a token Slack rejects is not registered', async () => {
    const r = await h.run(['credential', 'add', 'one', '--kind', 'slack'], slackValues, {
      slackApiBase: `${h.slack.apiBase}/missing`,
    })
    expect(r.code).toBe(1)
    expect(readLedger(h.home)).toEqual([])
  })
})

describe('interrupted operations converge when run again', () => {
  test('add stopped before the keychain write', async () => {
    const failed = await h.run(['credential', 'add', 'claude', '--kind', 'model'], [tokens.model], {
      keychain: failingOn(h.keychain, 'set'),
    })
    expect(failed.code).toBe(1)
    expect((await h.run(['credential', 'list'])).out).toContain('missing')
    expect((await addModel('claude')).code).toBe(0)
    const [record] = readLedger(h.home)
    expect(readLedger(h.home)).toHaveLength(1)
    expect(h.keychain.entries.get(record!.id)).toBe(tokens.model)
    expect((await addModel('claude')).code).toBe(1)
  })

  test('a slack add stopped before the keychain write only completes with the same app', async () => {
    await h.run(['credential', 'add', 'one', '--kind', 'slack'], slackValues, {
      keychain: failingOn(h.keychain, 'set'),
    })
    h.slack.identity.botId = 'B2'
    expect((await addSlack('one')).code).toBe(1)
    expect(h.keychain.entries.size).toBe(0)
    h.slack.identity.botId = 'B1'
    expect((await addSlack('one')).code).toBe(0)
    expect(h.keychain.entries.size).toBe(1)
  })

  test('remove stopped after the keychain delete', async () => {
    await addModel('claude')
    const failedRemove = await h.run(['credential', 'remove', 'claude'], [], {
      keychain: {
        ...h.keychain,
        delete: async (id) => (await h.keychain.delete(id), Promise.reject(new Error('injected'))),
      },
    })
    expect(failedRemove.code).toBe(1)
    expect((await h.run(['credential', 'list'])).out).toContain('missing')
    expect((await h.run(['credential', 'remove', 'claude'])).code).toBe(0)
    expect(readLedger(h.home)).toEqual([])
    expect(h.keychain.entries.size).toBe(0)
  })

  test('replace stopped before the keychain write leaves the ledger untouched', async () => {
    await addModel('claude')
    const [before] = readLedger(h.home)
    const failed = await h.run(['credential', 'replace', 'claude'], ['sk-ant-oat01-new'], {
      keychain: failingOn(h.keychain, 'set'),
    })
    expect(failed.code).toBe(1)
    expect(readLedger(h.home)).toEqual([before!])
    expect((await h.run(['credential', 'replace', 'claude'], ['sk-ant-oat01-new'])).code).toBe(0)
    expect(h.keychain.entries.get(before!.id)).toBe('sk-ant-oat01-new')
  })
})

describe('credential remove', () => {
  test('deletes the value and the record, and leaves no temp file', async () => {
    await addModel('claude')
    expect((await h.run(['credential', 'remove', 'claude'])).code).toBe(0)
    expect(readLedger(h.home)).toEqual([])
    expect(h.keychain.entries.size).toBe(0)
    expect(existsSync(join(h.home, 'credentials.json.tmp'))).toBe(false)
    expect((await h.run(['credential', 'remove', 'claude'])).code).toBe(1)
  })

  test('refuses a credential an Agent still uses and names every use', async () => {
    await addModel('claude')
    await h.run(['instance', 'create', 'dev'])
    assignLegacy('dev', 'model', 'claude')
    await h.run(['instance', 'create', 'prod'])
    assignLegacy('prod', 'model', 'claude')
    const r = await h.run(['credential', 'remove', 'claude'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('dev kurumi model')
    expect(r.err).toContain('prod kurumi model')
    expect((await h.run(['credential', 'list'])).out).toContain('claude')
    expect(h.keychain.entries.size).toBe(1)
  })

  test('removes a credential no Agent uses while Instances exist', async () => {
    await addModel('claude')
    await addModel('spare')
    await h.run(['instance', 'create', 'dev'])
    assignLegacy('dev', 'model', 'claude')
    expect((await h.run(['credential', 'remove', 'spare'])).code).toBe(0)
    expect(readLedger(h.home).map((r) => r.name)).toEqual(['claude'])
  })

  test('refuses a github credential an Agent still uses', async () => {
    await h.run(['credential', 'add', 'gh', '--kind', 'github'], [tokens.github])
    await h.run(['instance', 'create', 'dev'])
    assignLegacy('dev', 'github', 'gh')
    const r = await h.run(['credential', 'remove', 'gh'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('dev kurumi github')
    expect(readLedger(h.home).map((c) => c.name)).toEqual(['gh'])
  })

  test('refuses while an Instance DB needs a migration', async () => {
    await addModel('claude')
    await h.run(['instance', 'create', 'dev'])
    breakSchema(join(h.home, 'instances', 'dev', 'kurumi.db'), 'pending')
    const r = await h.run(['credential', 'remove', 'claude'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('kurumi migrate')
    expect(readLedger(h.home).map((c) => c.name)).toEqual(['claude'])
  })
})

test.skipIf(!lockSupported)('two CLIs at once do not lose a ledger write', async () => {
  const names = Array.from({ length: 8 }, (_, i) => `claude-${i}`)
  const results = await Promise.all(names.map((n) => addModel(n)))
  expect(results.map((r) => r.code)).toEqual(names.map(() => 0))
  expect(
    readLedger(h.home)
      .map((r) => r.name)
      .toSorted(),
  ).toEqual(names)
})

const ledgerFile = () => join(h.home, 'credentials.json')

const rewrite = (change: (ledger: Record<string, unknown>) => void) => {
  const ledger = JSON.parse(readFileSync(ledgerFile(), 'utf8'))
  change(ledger)
  writeFileSync(ledgerFile(), JSON.stringify(ledger))
}

// 台帳のロックを持つ間に別の CLI を走らせ、その CLI が待っている間に、使われなくなった Credential を消し終えた形にする。
const whileLedgerLocked = async (argv: string[], meanwhile: () => Promise<unknown>) => {
  let pending: ReturnType<typeof h.run> | undefined
  await locked(h.home, async () => {
    pending = h.run(argv)
    await Bun.sleep(200)
    await meanwhile()
    rewrite((ledger) => (ledger.credentials = []))
  })
  return pending!
}

const danglingAssignments = async () => {
  const shown = await Promise.all(
    ['dev', 'prod'].map((i) => h.run(['instance', 'show', i]).then((r) => r.out)),
  )
  return shown.join('\n').match(/.*not in the ledger.*/g) ?? []
}

describe.skipIf(!lockSupported)('credential remove racing an assignment', () => {
  test('agent set does not assign a credential removed while it waited', async () => {
    await addSlack('slack-app')
    await h.run(['instance', 'create', 'dev'])
    await h.run(['instance', 'create', 'prod'])
    const r = await whileLedgerLocked(
      ['agent', 'set', 'prod', '--slack-credential', 'slack-app'],
      async () => {},
    )
    expect(await danglingAssignments()).toEqual([])
    expect(r.err).toContain('no credential named slack-app')
  })

  test('instance create --from does not copy an instance removed while it waited', async () => {
    await addModel('claude')
    await h.run(['instance', 'create', 'dev'])
    const r = await whileLedgerLocked(['instance', 'create', 'prod', '--from', 'dev'], () =>
      h.run(['instance', 'remove', 'dev']),
    )
    expect(await danglingAssignments()).toEqual([])
    expect(r.err).toContain('no instance named dev')
  })
})

describe('ledger version', () => {
  test('a ledger without a version reads as version 1 and the next write adds the version', async () => {
    await addModel('claude')
    expect(JSON.parse(readFileSync(ledgerFile(), 'utf8')).version).toBe(1)
    rewrite((ledger) => delete ledger.version)
    expect((await h.run(['credential', 'list'])).out).toContain('claude')
    expect((await addModel('other')).code).toBe(0)
    const written = JSON.parse(readFileSync(ledgerFile(), 'utf8'))
    expect(written.version).toBe(1)
    expect(written.credentials).toHaveLength(2)
  })

  test('a newer version is refused with the file and both versions, and nothing is written', async () => {
    await addModel('claude')
    rewrite((ledger) => (ledger.version = 2))
    const before = readFileSync(ledgerFile(), 'utf8')
    const entries = h.keychain.entries.size
    for (const argv of [
      ['credential', 'list'],
      ['credential', 'add', 'other', '--kind', 'model'],
    ]) {
      const r = await h.run(argv, [tokens.model])
      expect(r.code).toBe(1)
      expect(r.err).toContain(ledgerFile())
      expect(r.err).toContain('version 2')
      expect(r.err).toContain('version 1')
    }
    expect(readFileSync(ledgerFile(), 'utf8')).toBe(before)
    expect(h.keychain.entries.size).toBe(entries)
  })
})
