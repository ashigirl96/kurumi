import { describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { agentRuntimeMigrations } from '../migrations.ts'
import { sessions } from '../schema.ts'
import { AgentRuntimeDb } from '../store.ts'
import { testDbLayer } from './db.ts'

const session = (id: string, channel: string, status: 'active' | 'lost' = 'active') => ({
  id,
  channel,
  conversation: 'c1',
  agent: 'a',
  status,
})

const insertAll = (...rows: ReturnType<typeof session>[]) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    for (const row of rows) yield* db.insert(sessions).values(row)
  })

const run = <A, E>(effect: Effect.Effect<A, E, AgentRuntimeDb>) =>
  Effect.runPromise(effect.pipe(Effect.provide(testDbLayer)))

describe('sessions の active 一意制約', () => {
  test('同じ channel と conversation に active を 2 つ入れると失敗する', async () => {
    const failure = await run(
      Effect.flip(insertAll(session('s1', 'slack'), session('s2', 'slack'))),
    )
    expect(String(failure.cause)).toContain('UNIQUE')
  })

  test('片方が lost なら入る', async () => {
    await run(insertAll(session('s1', 'slack', 'lost'), session('s2', 'slack')))
  })

  test('channel が違えば同じ conversation に active を入れられる', async () => {
    await run(insertAll(session('s1', 'slack'), session('s2', 'discord')))
  })
})

describe('sessions の path 列を消す migration', () => {
  test('path 列を持つ既存の行を残したまま当たり、列が無くなる', async () => {
    const all = readdirSync(agentRuntimeMigrations.migrationsFolder).toSorted()
    const before = mkdtempSync(join(tmpdir(), 'kurumi-migrations-'))
    for (const name of all.slice(0, -1)) {
      cpSync(join(agentRuntimeMigrations.migrationsFolder, name), join(before, name), {
        recursive: true,
      })
    }
    try {
      const columns = await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const db = yield* Drizzle.makeWithDefaults()
          yield* migrate(db, { ...agentRuntimeMigrations, migrationsFolder: before })
          yield* sql`INSERT INTO sessions (id, channel, conversation, agent, config_dir, workspace_dir, home_dir, status) VALUES ('s1', 'slack', 'c1', 'a', '/cfg', '/work', '/home', 'active')`
          yield* migrate(db, agentRuntimeMigrations)
          const kept = yield* sql<{ id: string }>`SELECT id FROM sessions`
          const info = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`
          expect(kept.map((r) => r.id)).toEqual(['s1'])
          return info.map((c) => c.name)
        }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
      )
      expect(columns).not.toContain('config_dir')
      expect(columns).not.toContain('workspace_dir')
      expect(columns).not.toContain('home_dir')
    } finally {
      rmSync(before, { recursive: true, force: true })
    }
  })
})
