import { describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { listAssignments } from '@kurumi/instance/assignment'
import { instanceMigrations } from '@kurumi/instance/migrations'
import {
  InstanceDb,
  ensureAgent,
  getSlackUser,
  listAgents,
  listChannels,
  setChannel,
} from '@kurumi/instance/store'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

const applied = readdirSync(instanceMigrations.migrationsFolder).toSorted()

const migratedFrom = <A>(
  name: string,
  before: Effect.Effect<void, unknown, SqlClient.SqlClient>,
  after: Effect.Effect<A, unknown, InstanceDb | SqlClient.SqlClient>,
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

describe('Slack の app を Channel に移す migration', () => {
  test('古い Instance の Slack の接続が既定の Agent の Channel になり、モデルは Assignment になり、利用者の id は Instance に残る', async () => {
    const { channels, assignments, user } = await migratedFrom(
      agentSlackApps,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO agents (name) VALUES ('kurumi')`
        yield* sql`INSERT INTO agent_credentials VALUES ('kurumi', 'model', 'cred-model')`
        yield* sql`INSERT INTO slack_connection VALUES (1, 'cred-slack', 'U1')`
      }),
      Effect.all({ channels: listChannels, assignments: listAssignments, user: getSlackUser }),
    )
    expect(channels.map((c) => `${c.agent} ${c.connectionId}`)).toEqual(['kurumi cred-slack'])
    expect(assignments.map((a) => `${a.agent} ${a.connectionId}`)).toEqual(['kurumi cred-model'])
    expect(user).toBe('U1')
  })

  test('Slack に繋いでいない Instance には Channel を足さず、agent_credentials は無くなる', async () => {
    const { channels, user, tables } = await migratedFrom(
      agentSlackApps,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO agents (name) VALUES ('kurumi')`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return {
          channels: yield* listChannels,
          user: yield* getSlackUser,
          tables: yield* sql`SELECT name FROM sqlite_master WHERE name = 'agent_credentials'`,
        }
      }),
    )
    expect(channels).toEqual([])
    expect(user).toBeUndefined()
    expect(tables).toEqual([])
  })

  test('1 つの app を 2 つの Agent の Channel にできない', async () => {
    const failure = await migratedFrom(
      agentSlackApps,
      Effect.void,
      Effect.gen(function* () {
        yield* ensureAgent('a')
        yield* ensureAgent('b')
        yield* setChannel('a', 'app')
        return yield* Effect.flip(setChannel('b', 'app'))
      }),
    )
    expect(String(failure.cause)).toContain('UNIQUE')
  })
})

const egressColumn = applied.find((n) => n.endsWith('_rich_saracen'))!

describe('Agent の外への通信を絞る列を足す migration', () => {
  test('前からある Agent は開けたままで、そのあとに作る Agent は絞る', async () => {
    const agents = await migratedFrom(
      egressColumn,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO agents (name) VALUES ('old')`
      }),
      Effect.gen(function* () {
        yield* ensureAgent('new')
        return yield* listAgents
      }),
    )
    expect(agents.map((a) => `${a.name} ${a.egress}`).toSorted()).toEqual([
      'new restricted',
      'old open',
    ])
  })

  test('表を作り直さず、列を足すだけである', () => {
    const sql = readFileSync(
      join(instanceMigrations.migrationsFolder, egressColumn, 'migration.sql'),
      'utf8',
    )
    expect(sql).not.toContain('__new_')
    expect(sql).toContain('ALTER TABLE `agents` ADD `egress`')
  })
})

const assignModelAndGithub = applied.find((n) => n.endsWith('_assign_model_and_github'))!

describe('モデルと GitHub の割り当てを Assignment に写す migration', () => {
  test('古い id をそのまま Connection の id にして、Default Decision を許可にする。Slack は写さない', async () => {
    const rows = await migratedFrom(
      assignModelAndGithub,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO agents (name) VALUES ('kurumi')`
        yield* sql`INSERT INTO agent_credentials VALUES ('kurumi', 'model', 'cred-model')`
        yield* sql`INSERT INTO agent_credentials VALUES ('kurumi', 'github', 'cred-github')`
        yield* sql`INSERT INTO agent_credentials VALUES ('kurumi', 'slack', 'cred-slack')`
      }),
      listAssignments,
    )
    expect(
      rows.map((r) => `${r.agent} ${r.connectionId} ${r.defaultDecision} ${r.cli.length}`),
    ).toEqual(['kurumi cred-github allow 0', 'kurumi cred-model allow 0'])
  })
})
