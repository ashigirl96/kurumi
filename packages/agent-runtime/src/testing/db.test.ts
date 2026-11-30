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
  test('同じ channel と conversation と Agent に active を 2 つ入れると失敗する', async () => {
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

  test('Agent が違えば同じ会話に active を入れられる', async () => {
    await run(insertAll(session('s1', 'slack'), { ...session('s2', 'slack'), agent: 'b' }))
  })
})

// 名前が `name` より前のマイグレーションだけを当てた DB で `body` を流し、残りを当てた後の値を返す。
const migratedFrom = <A>(
  name: string,
  before: Effect.Effect<void, unknown, SqlClient.SqlClient>,
  after: Effect.Effect<A, unknown, SqlClient.SqlClient>,
) => {
  const folder = mkdtempSync(join(tmpdir(), 'kurumi-migrations-'))
  for (const applied of readdirSync(agentRuntimeMigrations.migrationsFolder).filter(
    (n) => n < name,
  ))
    cpSync(join(agentRuntimeMigrations.migrationsFolder, applied), join(folder, applied), {
      recursive: true,
    })
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Drizzle.makeWithDefaults()
      yield* migrate(db, { ...agentRuntimeMigrations, migrationsFolder: folder })
      yield* before
      yield* migrate(db, agentRuntimeMigrations)
      return yield* after
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  ).finally(() => rmSync(folder, { recursive: true, force: true }))
}

describe('sessions の path 列を消す migration', () => {
  test('path 列を持つ既存の行を残したまま当たり、列が無くなる', async () => {
    const { kept, columns } = await migratedFrom(
      '20261129110248',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, config_dir, workspace_dir, home_dir, status) VALUES ('s1', 'slack', 'c1', 'a', '/cfg', '/work', '/home', 'active')`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const ids = yield* sql<{ id: string }>`SELECT id FROM sessions`
        const info = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`
        return { kept: ids.map((r) => r.id), columns: info.map((c) => c.name) }
      }),
    )
    expect(kept).toEqual(['s1'])
    expect(columns).not.toContain('config_dir')
    expect(columns).not.toContain('workspace_dir')
    expect(columns).not.toContain('home_dir')
  })
})

describe('Agent をキーに含める migration', () => {
  test('既存の受信は同じ会話の Session の Agent を持ち、別の Agent は同じメッセージの受信と Session を並べて持てる', async () => {
    const rows = await migratedFrom(
      '20261130103408',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s1', 'slack', 'D1', 'mine', 'active')`
        yield* sql`INSERT INTO inbound_messages (channel, conversation, platform_message_id, sender, body, received_at) VALUES ('slack', 'D1', 'm1', 'u', '待っている', 0)`
        yield* sql`INSERT INTO inbound_messages (channel, conversation, platform_message_id, sender, body, received_at, outcome) VALUES ('slack', 'C9', 't1', 'u', '/stop', 0, 'answered')`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s2', 'slack', 'D1', 'work', 'active')`
        yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, body, received_at) VALUES ('slack', 'D1', 'work', 'm1', 'u', '同じメッセージ', 0)`
        return yield* sql<{
          platform_message_id: string
          agent: string
        }>`SELECT platform_message_id, agent FROM inbound_messages ORDER BY id`
      }),
    )
    expect(rows.map((r) => [r.platform_message_id, r.agent])).toEqual([
      ['m1', 'mine'],
      ['t1', 'mine'],
      ['m1', 'work'],
    ])
  })
})

describe('利用許可を入れる migration', () => {
  test('Session を持つ会話は利用者のみになり、DM は表に載らず、待っている受信は利用者のものになる', async () => {
    const { levels, inbound } = await migratedFrom(
      '20261130110824',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s1', 'slack', 'C1', 'kurumi', 'ended')`
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s2', 'slack', 'C1', 'kurumi', 'active')`
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s3', 'slack', 'G1', 'kurumi', 'lost')`
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s4', 'slack', 'D1', 'kurumi', 'active')`
        yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, body, received_at) VALUES ('slack', 'C1', 'kurumi', 'm1', 'U1', '待っている', 0)`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return {
          levels: yield* sql<{
            conversation: string
            agent: string
            level: string
          }>`SELECT conversation, agent, level FROM access ORDER BY conversation`,
          inbound: yield* sql<{ from_user: number }>`SELECT from_user FROM inbound_messages`,
        }
      }),
    )
    expect(levels.map((r) => `${r.conversation} ${r.agent} ${r.level}`)).toEqual([
      'C1 kurumi user',
      'G1 kurumi user',
    ])
    expect(inbound).toEqual([{ from_user: 1 }])
  })
})
