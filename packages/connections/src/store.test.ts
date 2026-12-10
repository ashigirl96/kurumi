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

test('秘密は封をして置き、一覧には出さず、開き直しても有効なら読める', () => {
  const dir = fresh()
  const store = openConnections(dir)
  store.add('github', undefined, 'github_pat_secret-value')
  expect(store.list()).toEqual([
    {
      name: 'github',
      destinations: [...github],
      enabled: true,
      plugin: { name: 'github', secretField: 'token', enabled: true },
    },
  ])
  store.close()

  expect(readFileSync(join(dir, 'connections.db')).includes('github_pat_secret-value')).toBe(false)
  expect(statSync(join(dir, 'connections.db')).mode & 0o777).toBe(0o600)
  expect(statSync(join(dir, 'connections.key')).mode & 0o777).toBe(0o600)

  const reopened = openConnections(dir)
  const credentials = reopened.credentials()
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
  const added = store.add('github', undefined, 'github_pat_x')
  store.add('anthropic', undefined, 'sk-ant-oat-x')
  expect(store.list()).toContainEqual(added)
  expect(store.list()).toEqual([
    { name: 'anthropic', destinations: [...anthropic], enabled: true },
    {
      name: 'github',
      destinations: [...github],
      enabled: true,
      plugin: { name: 'github', secretField: 'token', enabled: true },
    },
  ])
  store.close()
})

test('enabled_connections の表が無い古い保管を開くと、既にある Connection は無効で読め、有効にすれば秘密が読める', () => {
  const dir = fresh()
  const first = openConnections(dir)
  first.add('anthropic', undefined, 'sk-ant-oat-x')
  first.close()
  const db = new Database(join(dir, 'connections.db'))
  db.run('drop table enabled_connections')
  db.close()

  for (let i = 0; i < 2; i++) {
    const store = openConnections(dir)
    expect(store.list()).toEqual([
      { name: 'anthropic', destinations: [...anthropic], enabled: false },
    ])
    expect(store.credentials().size).toBe(0)
    store.close()
  }
  const store = openConnections(dir)
  store.setEnabled('anthropic', true)
  expect(store.credentials().get('api.anthropic.com:443')?.secret).toBe('sk-ant-oat-x')
  store.close()
})

test('無効にした Connection の秘密は渡さず、何度有効・無効にしても同じ状態に収まり、開き直しても残る', () => {
  const dir = fresh()
  const store = openConnections(dir)
  store.add('github', undefined, 'github_pat_x')
  store.add('anthropic', undefined, 'sk-ant-oat-x')
  store.setEnabled('github', false)
  store.setEnabled('github', false)
  expect([...store.credentials().keys()]).toEqual(['api.anthropic.com:443'])
  expect(store.list().map((c) => [c.name, c.enabled])).toEqual([
    ['anthropic', true],
    ['github', false],
  ])
  store.close()

  const reopened = openConnections(dir)
  expect(reopened.list().map((c) => c.enabled)).toEqual([true, false])
  reopened.setEnabled('github', true)
  reopened.setEnabled('github', true)
  expect(reopened.credentials().size).toBe(3)
  expect(() => reopened.setEnabled('slack', true)).toThrow(ConnectionError)
  reopened.close()
})

test('同じ名前・同じ宛先の 2 つ目と、悪い名前は断り、消した Connection はもう無い', () => {
  const store = openConnections(fresh())
  store.add('github', undefined, 'github_pat_x')
  expect(() => store.add('anthropic', 'github', 'sk-ant-oat-x')).toThrow('already exists')
  expect(() => store.add('github', 'github-2', 'github_pat_x')).toThrow(
    'already belongs to connection github',
  )
  expect(() => store.add('anthropic', 'Bad Name', 'sk-ant-oat-x')).toThrow(
    'invalid connection name',
  )
  store.remove('github')
  expect(store.list()).toEqual([])
  expect(() => store.remove('github')).toThrow('no connection named github')
  store.add('github', undefined, 'github_pat_x')
  store.setEnabled('github', false)
  store.remove('github')
  store.add('github', undefined, 'github_pat_y')
  expect(store.list().map((c) => c.enabled)).toEqual([true])
  store.close()
})

test('雛形に無い名前、接頭辞の違う秘密、空・空白・制御文字を含む秘密は断り、何も保管しない', () => {
  const store = openConnections(fresh())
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

test('封を別の名前の行へ写しても開けない', () => {
  const dir = fresh()
  const store = openConnections(dir)
  store.add('github', undefined, 'github_pat_x')
  store.add('anthropic', undefined, 'sk-ant-oat-x')
  store.close()
  const db = new Database(join(dir, 'connections.db'))
  db.run(
    "update connections set secret = (select secret from connections where name = 'github') where name = 'anthropic'",
  )
  db.close()
  const reopened = openConnections(dir)
  expect(() => reopened.credentials()).toThrow()
  reopened.close()
})

test('鍵が違えば秘密は開けない', () => {
  const dir = fresh()
  const store = openConnections(dir)
  store.add('github', undefined, 'github_pat_x')
  store.close()
  rmSync(join(dir, 'connections.key'))
  const other = openConnections(dir)
  expect(() => other.credentials()).toThrow()
  other.close()
})

test('追加した Connection の Plugin は有効で、無効にすると開き直しても残る', () => {
  const dir = fresh()
  const store = openConnections(dir)
  store.add('github', undefined, 'github_pat_x')
  expect(store.list()[0]?.plugin?.enabled).toBe(true)
  store.setPluginEnabled('github', false)
  store.setPluginEnabled('github', false)
  store.close()

  const reopened = openConnections(dir)
  expect(reopened.list()[0]?.plugin?.enabled).toBe(false)
  reopened.setPluginEnabled('github', true)
  expect(reopened.list()[0]?.plugin?.enabled).toBe(true)
  reopened.close()
})

test('Connection の有効・無効と Plugin の有効・無効は互いに触らず、Plugin を無効にしても秘密は渡る', () => {
  const store = openConnections(fresh())
  store.add('github', undefined, 'github_pat_x')
  store.setPluginEnabled('github', false)
  expect(store.credentials().get('api.github.com:443')?.secret).toBe('github_pat_x')

  store.setEnabled('github', false)
  expect(store.list()[0]).toMatchObject({ enabled: false, plugin: { enabled: false } })
  expect(store.credentials().size).toBe(0)
  store.setEnabled('github', true)
  expect(store.list()[0]).toMatchObject({ enabled: true, plugin: { enabled: false } })

  store.setPluginEnabled('github', true)
  store.setEnabled('github', false)
  expect(store.list()[0]).toMatchObject({ enabled: false, plugin: { enabled: true } })
  store.close()
})

test('Connection を消して足し直すと、Plugin は有効に戻る', () => {
  const store = openConnections(fresh())
  store.add('github', undefined, 'github_pat_x')
  store.setPluginEnabled('github', false)
  store.remove('github')
  store.add('github', undefined, 'github_pat_x')
  expect(store.list()[0]?.plugin?.enabled).toBe(true)
  store.close()
})

test('Plugin の有効・無効は、無い Connection と Plugin の無い Connection では断る', () => {
  const store = openConnections(fresh())
  store.add('anthropic', undefined, 'sk-ant-oat-x')
  expect(() => store.setPluginEnabled('nope', false)).toThrow(ConnectionError)
  expect(() => store.setPluginEnabled('anthropic', false)).toThrow('has no Plugin')
  store.close()
})
