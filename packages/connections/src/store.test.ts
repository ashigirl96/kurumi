import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { templates } from './model.ts'
import { openConnections } from './store.ts'

const dirs: string[] = []
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-connections-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const github = templates['github']!.destinations
const anthropic = templates['anthropic']!.destinations
const agent = 'agent-1'
const other = 'agent-2'
const open = (dir: string) => openConnections(dir, agent)

test('秘密は封をして置き、一覧には出さず、Grant した Agent にだけ開き直しても読める', () => {
  const dir = fresh()
  const store = open(dir)
  store.add('github', undefined, 'github_pat_secret-value')
  expect(store.list()).toEqual([
    {
      name: 'github',
      destinations: [...github],
      plugin: { name: 'github', secretField: 'token' },
    },
  ])
  store.grant(agent, 'github')
  store.close()

  expect(readFileSync(join(dir, 'connections.db')).includes('github_pat_secret-value')).toBe(false)
  expect(statSync(join(dir, 'connections.db')).mode & 0o777).toBe(0o600)
  expect(statSync(join(dir, 'connections.key')).mode & 0o777).toBe(0o600)

  const reopened = open(dir)
  const { credentials } = reopened.snapshot(agent)
  expect(credentials.get('api.github.com:443')).toEqual({
    connection: 'github',
    attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
    secret: 'github_pat_secret-value',
  })
  expect(credentials.get('github.com:443')?.attach).toEqual({
    kind: 'basic',
    username: 'x-access-token',
  })
  expect(reopened.snapshot(other).credentials.size).toBe(0)
  reopened.close()
})

test('Connection を足しても Grant は作られず、Grant の Plugin は有効で始まる', () => {
  const store = open(fresh())
  store.add('github', undefined, 'github_pat_x')
  store.add('anthropic', undefined, 'sk-ant-oat-x')
  expect(store.grants(agent)).toEqual([])
  expect(store.snapshot(agent).credentials.size).toBe(0)
  store.grant(agent, 'github')
  store.grant(agent, 'anthropic')
  expect(store.grants(agent)).toEqual([
    { connection: 'anthropic', destinations: [...anthropic] },
    {
      connection: 'github',
      destinations: [...github],
      plugin: { name: 'github', secretField: 'token', enabled: true },
    },
  ])
  store.close()
})

test('同じ宛先の Connection は 2 つ保管でき、同じ Agent に両方を Grant するのは断られるが、別の Agent なら通る', () => {
  const store = open(fresh())
  store.add('github', undefined, 'github_pat_x')
  store.add('github', 'github-2', 'github_pat_y')
  store.grant(agent, 'github')
  expect(() => store.grant(agent, 'github-2')).toThrow('already granted through connection github')
  expect(() => store.grant(agent, 'github')).toThrow('already has a Grant')
  store.grant(other, 'github-2')
  expect(store.snapshot(other).credentials.get('api.github.com:443')?.secret).toBe('github_pat_y')
  expect(store.grants(agent).map((g) => g.connection)).toEqual(['github'])
  store.close()
})

test('Grant を外すと秘密は渡らなくなり、外し直しと無い Connection の Grant は断る', () => {
  const store = open(fresh())
  store.add('github', undefined, 'github_pat_x')
  store.add('anthropic', undefined, 'sk-ant-oat-x')
  store.grant(agent, 'github')
  store.grant(agent, 'anthropic')
  store.revoke(agent, 'github')
  expect([...store.snapshot(agent).credentials.keys()]).toEqual(['api.anthropic.com:443'])
  expect(() => store.revoke(agent, 'github')).toThrow('has no Grant')
  expect(() => store.grant(agent, 'slack')).toThrow('no connection named slack')
  expect(store.list().map((c) => c.name)).toEqual(['anthropic', 'github'])
  store.close()
})

test('同じ名前と悪い名前は断り、Connection を消すと Grant も消え、足し直した Connection は Grant されない', () => {
  const store = open(fresh())
  store.add('github', undefined, 'github_pat_x')
  expect(() => store.add('anthropic', 'github', 'sk-ant-oat-x')).toThrow('already exists')
  expect(() => store.add('anthropic', 'Bad Name', 'sk-ant-oat-x')).toThrow(
    'invalid connection name',
  )
  store.grant(agent, 'github')
  store.grant(other, 'github')
  store.remove('github')
  expect(store.list()).toEqual([])
  expect(store.grants(agent)).toEqual([])
  expect(store.grants(other)).toEqual([])
  expect(() => store.remove('github')).toThrow('no connection named github')
  store.add('github', undefined, 'github_pat_y')
  expect(store.grants(agent)).toEqual([])
  store.close()
})

test('雛形に無い名前、接頭辞の違う秘密、空・空白・制御文字を含む秘密は断り、何も保管しない', () => {
  const store = open(fresh())
  expect(() => store.add('slack', undefined, 'xoxb-x')).toThrow('unknown template: slack')
  expect(() => store.add('anthropic', undefined, 'github_pat_x')).toThrow(
    'the secret for anthropic must start with sk-ant-oat',
  )
  for (const secret of ['', 'sk-ant-oat x', 'sk-ant-oat\nx'])
    expect(() => store.add('anthropic', undefined, secret)).toThrow(
      'the secret must be printable ASCII without spaces',
    )
  expect(store.list()).toEqual([])
  store.close()
})

test('Credential を差し替えても、名前・宛先・Grant は保たれ、新しい値だけが渡り、悪い値は断って古い値を残す', () => {
  const dir = fresh()
  const store = open(dir)
  store.add('github', 'work', 'github_pat_old')
  store.grant(agent, 'work')
  store.grant(other, 'work')
  expect(store.agentsOf('work').toSorted()).toEqual([agent, other])
  expect(store.replaceCredential('work', 'github_pat_new')).toEqual(store.list()[0]!)
  expect(store.list().map((c) => c.name)).toEqual(['work'])
  expect(store.grants(other).map((g) => g.connection)).toEqual(['work'])
  expect(store.snapshot(agent).credentials.get('api.github.com:443')?.secret).toBe('github_pat_new')
  expect(() => store.replaceCredential('work', 'sk-ant-oat-wrong')).toThrow('must start with')
  expect(() => store.replaceCredential('work', 'github_pat_x y')).toThrow('printable ASCII')
  expect(() => store.replaceCredential('missing', 'github_pat_x')).toThrow('no connection named')
  expect(store.snapshot(agent).credentials.get('api.github.com:443')?.secret).toBe('github_pat_new')
  store.close()
  const reopened = open(dir)
  expect(reopened.snapshot(agent).credentials.get('github.com:443')?.secret).toBe('github_pat_new')
  reopened.close()
})

test('封を別の名前の行へ写しても開けない', () => {
  const dir = fresh()
  const store = open(dir)
  store.add('github', undefined, 'github_pat_x')
  store.add('anthropic', undefined, 'sk-ant-oat-x')
  store.grant(agent, 'anthropic')
  store.close()
  const db = new Database(join(dir, 'connections.db'))
  db.run(
    "update connections set secret = (select secret from connections where name = 'github') where name = 'anthropic'",
  )
  db.close()
  const reopened = open(dir)
  expect(() => reopened.snapshot(agent)).toThrow()
  reopened.close()
})

test('鍵が違えば秘密は開けない', () => {
  const dir = fresh()
  const store = open(dir)
  store.add('github', undefined, 'github_pat_x')
  store.grant(agent, 'github')
  store.close()
  rmSync(join(dir, 'connections.key'))
  const another = open(dir)
  expect(() => another.snapshot(agent)).toThrow()
  another.close()
})

test('Plugin の有効・無効は Grant ごとで、無効にしても秘密は渡り、開き直しても残る', () => {
  const dir = fresh()
  const store = open(dir)
  store.add('github', undefined, 'github_pat_x')
  store.grant(agent, 'github')
  store.grant(other, 'github')
  store.setPluginEnabled(agent, 'github', false)
  store.setPluginEnabled(agent, 'github', false)
  const snapshot = store.snapshot(agent)
  expect(snapshot.credentials.get('api.github.com:443')?.secret).toBe('github_pat_x')
  expect(snapshot.grants[0]?.plugin?.enabled).toBe(false)
  expect(store.snapshot(other).grants[0]?.plugin?.enabled).toBe(true)
  store.close()

  const reopened = open(dir)
  expect(reopened.grants(agent)[0]?.plugin?.enabled).toBe(false)
  reopened.setPluginEnabled(agent, 'github', true)
  expect(reopened.grants(agent)[0]?.plugin?.enabled).toBe(true)
  reopened.revoke(agent, 'github')
  reopened.grant(agent, 'github')
  expect(reopened.grants(agent)[0]?.plugin?.enabled).toBe(true)
  reopened.close()
})

test('Plugin の有効・無効は、Grant の無い組と Plugin の無い Connection では断る', () => {
  const store = open(fresh())
  store.add('anthropic', undefined, 'sk-ant-oat-x')
  store.add('github', undefined, 'github_pat_x')
  store.grant(agent, 'anthropic')
  expect(() => store.setPluginEnabled(agent, 'github', false)).toThrow('has no Grant')
  expect(() => store.setPluginEnabled(agent, 'anthropic', false)).toThrow('has no Plugin')
  store.close()
})

const oldForm = (dir: string, setup: (db: Database) => void) => {
  const db = new Database(join(dir, 'connections.db'))
  db.run('pragma foreign_keys = on')
  db.run(
    'create table connections (name text primary key, destinations text not null, secret blob not null, plugin text) strict',
  )
  db.run(
    'create table enabled_connections (name text primary key references connections(name) on delete cascade) strict',
  )
  db.run(
    'create table disabled_plugins (name text primary key references connections(name) on delete cascade) strict',
  )
  setup(db)
  db.close()
}

// 古い形の保管を作るために、新しい保管で封をした行を写す
const sealedRows = (names: readonly string[]) => {
  const src = fresh()
  const store = open(src)
  for (const name of names)
    store.add(name, undefined, name === 'github' ? 'github_pat_x' : 'sk-ant-oat-x')
  store.close()
  return { dir: src, names }
}

const oldStore = (enabled: readonly string[], pluginDisabled: readonly string[]) => {
  const { dir: src } = sealedRows(['anthropic', 'github'])
  const dir = fresh()
  copyFileSync(join(src, 'connections.key'), join(dir, 'connections.key'))
  oldForm(dir, (db) => {
    const from = new Database(join(src, 'connections.db'), { readonly: true })
    for (const r of from
      .query<{ name: string; destinations: string; secret: Uint8Array; plugin: string | null }, []>(
        'select * from connections',
      )
      .all())
      db.query('insert into connections values (?, ?, ?, ?)').run(
        r.name,
        r.destinations,
        r.secret,
        r.plugin,
      )
    from.close()
    for (const n of enabled) db.query('insert into enabled_connections values (?)').run(n)
    for (const n of pluginDisabled) db.query('insert into disabled_plugins values (?)').run(n)
  })
  return dir
}

test('古い形の保管は、有効だった Connection だけを Default Agent に Grant して移り、無効だった Connection は残る', () => {
  const dir = oldStore(['github'], ['github'])
  const store = open(dir)
  expect(store.list().map((c) => c.name)).toEqual(['anthropic', 'github'])
  expect(store.grants(agent)).toEqual([
    {
      connection: 'github',
      destinations: [...github],
      plugin: { name: 'github', secretField: 'token', enabled: false },
    },
  ])
  expect(store.grants(other)).toEqual([])
  expect(store.snapshot(agent).credentials.get('api.github.com:443')?.secret).toBe('github_pat_x')
  store.close()
  const tables = new Database(join(dir, 'connections.db'), { readonly: true })
    .query<{ name: string }, []>("select name from sqlite_master where type = 'table'")
    .all()
    .map((t) => t.name)
  expect(tables).not.toContain('enabled_connections')
  expect(tables).not.toContain('disabled_plugins')
})

test('移行の後に Grant を外し Plugin を変えて開き直しても、移行は戻さない', () => {
  const dir = oldStore(['anthropic', 'github'], [])
  const first = open(dir)
  first.revoke(agent, 'anthropic')
  first.setPluginEnabled(agent, 'github', false)
  first.close()
  const second = open(dir)
  expect(second.grants(agent).map((g) => [g.connection, g.plugin?.enabled])).toEqual([
    ['github', false],
  ])
  second.close()
})

test('移行の 1 つ目の文だけが通って落ちた形からも、次の起動で 1 度だけ成り立つ', () => {
  const dir = oldStore(['github'], [])
  const db = new Database(join(dir, 'connections.db'))
  db.run(
    'create table grants (agent text not null, connection text not null references connections(name) on delete cascade, plugin_enabled integer not null default 1, primary key (agent, connection)) strict',
  )
  db.close()
  const store = open(dir)
  expect(store.grants(agent).map((g) => g.connection)).toEqual(['github'])
  store.close()
  expect(
    open(dir)
      .grants(agent)
      .map((g) => g.connection),
  ).toEqual(['github'])
})

test('enabled_connections の表が無い古い保管は、どの Connection も Grant せずに移る', () => {
  const dir = oldStore([], [])
  const db = new Database(join(dir, 'connections.db'))
  db.run('drop table enabled_connections')
  db.close()
  const store = open(dir)
  expect(store.list()).toHaveLength(2)
  expect(store.grants(agent)).toEqual([])
  store.close()
})

test('Agent の Grant をすべて外しても、Connection と別の Agent の Grant は残る', () => {
  const store = open(fresh())
  store.add('github', undefined, 'github_pat_x')
  store.grant(agent, 'github')
  store.grant(other, 'github')
  store.revokeAll(agent)
  store.revokeAll(agent)
  expect(store.grants(agent)).toEqual([])
  expect(store.grants(other).map((g) => g.connection)).toEqual(['github'])
  expect(store.list().map((c) => c.name)).toEqual(['github'])
  store.close()
})
