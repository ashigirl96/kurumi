import { describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { instanceMigrations } from '@kurumi/instance/migrations'
import {
  InstanceDb,
  assignCredential,
  ensureAgent,
  getSlackUser,
  listAgentCredentials,
} from '@kurumi/instance/store'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

const applied = readdirSync(instanceMigrations.migrationsFolder).toSorted()

// 名前が `name` より前のマイグレーションだけを当てた DB で `before` を流し、残りを当てた後に `after` を流す。
const migratedFrom = <A>(
  name: string,
  before: Effect.Effect<void, unknown, SqlClient.SqlClient>,
  after: Effect.Effect<A, unknown, InstanceDb>,
) => {
  const folder = mkdtempSync(join(tmpdir(), 'kurumi-instance-migrations-'))
  for (const earlier of applied.filter((n) => n < name))
    cpSync(join(instanceMigrations.migrationsFolder, earlier), join(folder, earlier), {
      recursive: true,
    })
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Drizzle.makeWithDefaults()
      yield* migrate(db, { ...instanceMigrations, migrationsFolder: folder })
      yield* before
      yield* migrate(db, instanceMigrations)
      return yield* after.pipe(Effect.provide(InstanceDb.layer))
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  ).finally(() => rmSync(folder, { recursive: true, force: true }))
}

const agentSlackApps = applied.find((n) => n > '20261129110721_spooky_fabian_cortez')!

describe('Slack の app を Agent の割り当てに移す migration', () => {
  test('Instance の Slack の接続が既定の Agent の割り当てになり、利用者の id は Instance に残る', async () => {
    const { assignments, user } = await migratedFrom(
      agentSlackApps,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO agents (name) VALUES ('kurumi')`
        yield* sql`INSERT INTO agent_credentials VALUES ('kurumi', 'model', 'cred-model')`
        yield* sql`INSERT INTO slack_connection VALUES (1, 'cred-slack', 'U1')`
      }),
      Effect.all({ assignments: listAgentCredentials, user: getSlackUser }),
    )
    expect(assignments.map((a) => `${a.agent} ${a.purpose} ${a.credentialId}`).toSorted()).toEqual([
      'kurumi model cred-model',
      'kurumi slack cred-slack',
    ])
    expect(user).toBe('U1')
  })

  test('Slack に繋いでいない Instance には何も足さない', async () => {
    const { assignments, user } = await migratedFrom(
      agentSlackApps,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO agents (name) VALUES ('kurumi')`
      }),
      Effect.all({ assignments: listAgentCredentials, user: getSlackUser }),
    )
    expect(assignments).toEqual([])
    expect(user).toBeUndefined()
  })

  test('1 つの app を 2 つの Agent に割り当てられない', async () => {
    const failure = await migratedFrom(
      agentSlackApps,
      Effect.void,
      Effect.gen(function* () {
        yield* ensureAgent('a')
        yield* ensureAgent('b')
        yield* assignCredential('a', 'slack', 'app')
        yield* assignCredential('a', 'model', 'shared')
        yield* assignCredential('b', 'model', 'shared')
        return yield* Effect.flip(assignCredential('b', 'slack', 'app'))
      }),
    )
    expect(String(failure.cause)).toContain('UNIQUE')
  })
})
