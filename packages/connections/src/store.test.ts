import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { templates } from './model.ts'
import { ConnectionError, openConnections } from './store.ts'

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

test('秘密は封をして置き、一覧には出さず、開き直しても名指せば読める', () => {
  const dir = fresh()
  const store = openConnections(dir)
  store.add('github', github, 'github_pat_secret-value')
  expect(store.list()).toEqual([{ name: 'github', destinations: [...github] }])
  store.close()

  expect(readFileSync(join(dir, 'connections.db')).includes('github_pat_secret-value')).toBe(false)
  expect(statSync(join(dir, 'connections.db')).mode & 0o777).toBe(0o600)
  expect(statSync(join(dir, 'connections.key')).mode & 0o777).toBe(0o600)

  const reopened = openConnections(dir)
  const credentials = reopened.credentials(['github'])
  expect(credentials.get('api.github.com:443')).toEqual({
    connection: 'github',
    attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
    secret: 'github_pat_secret-value',
  })
  expect(credentials.get('github.com:443')?.attach).toEqual({
    kind: 'basic',
    username: 'x-access-token',
  })
  reopened.close()
})

test('Template の Plugin は Connection に写り、Plugin の無い Connection も足せる', () => {
  const store = openConnections(fresh())
  store.add('github', github, 'pat', templates['github']!.plugin)
  store.add('anthropic', anthropic, 'oat')
  expect(store.list()).toEqual([
    { name: 'anthropic', destinations: [...anthropic] },
    { name: 'github', destinations: [...github], plugin: { name: 'github', secretField: 'token' } },
  ])
  store.close()
})

test('plugin の列が無い古い保管を開いても、既にある Connection は Plugin なしで読め、何度開いても壊れない', () => {
  const dir = fresh()
  const first = openConnections(dir)
  first.add('anthropic', anthropic, 'oat')
  first.close()
  const db = new Database(join(dir, 'connections.db'))
  const row = db.query<{ secret: Uint8Array }, []>('select secret from connections').get()!
  db.run('drop table connections')
  db.run(
    'create table connections (name text primary key, destinations text not null, secret blob not null) strict',
  )
  db.query('insert into connections values (?, ?, ?)').run(
    'anthropic',
    JSON.stringify(anthropic),
    row.secret,
  )
  db.close()

  for (let i = 0; i < 2; i++) {
    const store = openConnections(dir)
    expect(store.list()).toEqual([{ name: 'anthropic', destinations: [...anthropic] }])
    expect(store.credentials(['anthropic']).get('api.anthropic.com:443')?.secret).toBe('oat')
    store.close()
  }
})

test('名指さなかった Connection の秘密は渡さない', () => {
  const store = openConnections(fresh())
  store.add('github', github, 'pat')
  store.add('anthropic', anthropic, 'oat')
  expect([...store.credentials(['anthropic']).keys()]).toEqual(['api.anthropic.com:443'])
  expect(() => store.credentials(['slack'])).toThrow(ConnectionError)
  store.close()
})

test('同じ名前・同じ宛先の 2 つ目と、悪い名前と空の秘密は断り、消した Connection はもう無い', () => {
  const store = openConnections(fresh())
  store.add('github', github, 'pat')
  expect(() => store.add('github', anthropic, 'x')).toThrow('already exists')
  expect(() => store.add('github-2', github, 'x')).toThrow('already belongs to connection github')
  expect(() => store.add('Bad Name', anthropic, 'x')).toThrow('invalid connection name')
  expect(() => store.add('anthropic', anthropic, '')).toThrow('empty')
  store.remove('github')
  expect(store.list()).toEqual([])
  expect(() => store.remove('github')).toThrow('no connection named github')
  store.close()
})

test('封を別の名前の行へ写しても開けない', () => {
  const dir = fresh()
  const store = openConnections(dir)
  store.add('github', github, 'pat')
  store.add('anthropic', anthropic, 'oat')
  store.close()
  const db = new Database(join(dir, 'connections.db'))
  db.run(
    "update connections set secret = (select secret from connections where name = 'github') where name = 'anthropic'",
  )
  db.close()
  const reopened = openConnections(dir)
  expect(() => reopened.credentials(['anthropic'])).toThrow()
  reopened.close()
})

test('鍵が違えば秘密は開けない', () => {
  const dir = fresh()
  const store = openConnections(dir)
  store.add('github', github, 'pat')
  store.close()
  rmSync(join(dir, 'connections.key'))
  const other = openConnections(dir)
  expect(() => other.credentials(['github'])).toThrow()
  other.close()
})
