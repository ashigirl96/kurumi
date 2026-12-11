import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect } from 'effect'

import { kurumiTest } from './testing/kurumi.ts'

const github = { template: 'github', secret: 'github_pat_x' }

test('Connection を足しても Grant は作られず、どの Agent の Run にも秘密は渡らない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.addConnection(github)
      expect(yield* kurumi.listGrants()).toMatchObject([{ connection: 'anthropic' }])
      yield* kurumi.sendMessage({ text: 'hi' })
      const { credentials } = yield* (yield* t.sandbox.run(0)).setup
      expect([...credentials.keys()].filter((k) => !k.startsWith('kurumi.internal'))).toEqual([
        'api.anthropic.com:443',
      ])
    }),
  ))

test('Grant した Connection の Credential が Run に渡り、Plugin を無効にした Grant は Codemode の設定から外れるが Credential には残る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.addConnection(github)
      yield* kurumi.addGrant({ connection: 'github' })
      yield* kurumi.sendMessage({ text: 'one' })
      const first = yield* (yield* t.sandbox.run(0)).setup
      expect(first.credentials.get('api.github.com:443')?.connection).toBe('github')
      expect(JSON.parse(first.codemodeConfig).connections).toEqual([
        expect.objectContaining({ name: 'github', plugin: 'github' }),
      ])

      yield* kurumi.setGrantPluginEnabled('github', false)
      yield* kurumi.sendMessage({ text: 'two' })
      const second = yield* (yield* t.sandbox.run(1)).setup
      expect(second.credentials.get('api.github.com:443')?.secret).toBe('github_pat_x')
      expect(JSON.parse(second.codemodeConfig)).toEqual({ connections: [] })
      expect(second.actionGuide).not.toContain('github')
    }),
  ))

test('同じ宛先の Connection は 2 つ保管でき、同じ Agent への 2 つ目の Grant は断られ、Connection を消すと Grant も消える', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.addConnection(github)
      yield* kurumi.addConnection({ ...github, name: 'github-2' })
      yield* kurumi.addGrant({ connection: 'github' })
      expect(yield* Effect.flip(kurumi.addGrant({ connection: 'github-2' }))).toMatchObject({
        _tag: 'GrantRejected',
        message: expect.stringContaining('already granted through connection github'),
      })
      yield* kurumi.removeConnection('github')
      expect((yield* kurumi.listGrants()).map((g) => g.connection)).toEqual(['anthropic'])
      yield* kurumi.addGrant({ connection: 'github-2' })
    }),
  ))

test('モデルの Grant が無い Agent では Run が断られるが、Shell は開ける', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.removeGrant('anthropic')
      expect(yield* Effect.flip(kurumi.sendMessage({ text: 'hi' }))).toMatchObject({
        _tag: 'MessageRejected',
        message: expect.stringContaining('api.anthropic.com:443'),
      })
      const shell = yield* kurumi.openShell({
        sessionId: undefined,
        columns: 80,
        rows: 24,
        output: () => {},
      })
      expect(t.sandbox.shells()).toHaveLength(1)
      expect(t.sandbox.shells()[0]!.request.credentials.size).toBe(0)
      yield* shell.close
    }),
  ))

test('古い形の connections.db で起こすと、有効だった Connection だけが Default Agent に Grant され、起こし直しでは戻らない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const first = yield* t.open()
      yield* first.kurumi.addConnection(github)
      yield* first.stop
      const db = new Database(join(t.home, 'connections.db'))
      db.run('drop table grants')
      db.run(
        'create table enabled_connections (name text primary key references connections(name)) strict',
      )
      db.run(
        'create table disabled_plugins (name text primary key references connections(name)) strict',
      )
      db.run("insert into enabled_connections values ('github')")
      db.run("insert into disabled_plugins values ('github')")
      db.run('pragma user_version = 0')
      db.close()

      const migrated = yield* t.open()
      expect(yield* migrated.kurumi.listGrants()).toMatchObject([
        { connection: 'github', plugin: { name: 'github', enabled: false } },
      ])
      expect((yield* migrated.kurumi.listConnections).map((c) => c.name)).toEqual([
        'anthropic',
        'github',
      ])
      yield* migrated.kurumi.removeGrant('github')
      yield* migrated.stop
      const again = yield* t.open()
      expect(yield* again.kurumi.listGrants()).toEqual([])
    }),
  ))
