import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
import { Cause, Effect, Exit } from 'effect'
import { SqlClient } from 'effect/sql'

import { dbLayer } from './db-layer.ts'
import { savedInbound } from './testing.ts'

const fixture = (name: string) => ({
  migrationsFolder: join(import.meta.dir, 'fixtures/rebuild', name),
  migrationsTable: '__drizzle_migrations_fixture',
})

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kurumi-db-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = <A, E>(
  effect: Effect.Effect<A, E, SqlClient.SqlClient | AgentRuntimeDb>,
  layer: ReturnType<typeof dbLayer>,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)))

const names = (rows: readonly { name: string }[]) => rows.map((r) => r.name)

describe('dbLayer startup', () => {
  test('a fresh in-memory DB has every table, foreign keys on, synchronous FULL and fullfsync on', async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const tables = yield* sql<{
          name: string
        }>`SELECT name FROM sqlite_master WHERE type = 'table'`
        const fk = yield* sql<{ foreign_keys: number }>`PRAGMA foreign_keys`
        const sync = yield* sql<{ synchronous: number }>`PRAGMA synchronous`
        const fullfsync = yield* sql<{ fullfsync: number }>`PRAGMA fullfsync`
        return {
          tables: names(tables),
          fk: fk[0]?.foreign_keys,
          sync: sync[0]?.synchronous,
          fullfsync: fullfsync[0]?.fullfsync,
        }
      }),
      dbLayer(':memory:', 'migrate'),
    )
    expect(result.tables).toEqual(
      expect.arrayContaining([
        'inbound_messages',
        'turns',
        'tool_calls',
        'outbound_messages',
        'sessions',
        '__drizzle_migrations_agent_runtime',
      ]),
    )
    expect(result.fk).toBe(1)
    expect(result.sync).toBe(2)
    expect(result.fullfsync).toBe(1)
  })

  test('a file DB opens in WAL with a five-second busy timeout and durable commits', async () => {
    const file = join(dir, 'k.db')
    const pragmas = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const [wal] = yield* sql`PRAGMA journal_mode`
      const [timeout] = yield* sql`PRAGMA busy_timeout`
      const [sync] = yield* sql`PRAGMA synchronous`
      const [fullfsync] = yield* sql`PRAGMA fullfsync`
      return [wal, timeout, sync, fullfsync]
    })
    for (const mode of ['migrate', 'check'] as const) {
      expect(await run(pragmas, dbLayer(file, mode))).toEqual([
        { journal_mode: 'wal' },
        { timeout: 5000 },
        { synchronous: 2 },
        { fullfsync: 1 },
      ])
    }
  })

  test('restarting twice keeps the saved message and the start still succeeds', async () => {
    const file = join(dir, 'k.db')
    const saveAgain = () => run(savedInbound('m1'), dbLayer(file, 'migrate'))
    expect(await saveAgain()).toBe(true)
    expect(await saveAgain()).toBe(false)
    expect(await saveAgain()).toBe(false)
  })

  test('a pre-existing table that conflicts with a migration stops the start', async () => {
    const file = join(dir, 'k.db')
    const raw = new Database(file)
    raw.run('CREATE TABLE turns (x)')
    raw.close()
    const exit = await Effect.runPromiseExit(
      Effect.void.pipe(Effect.provide(dbLayer(file, 'migrate'))),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(String(exit)).toContain('already exists')
  })

  test('a foreign key violation already in the file stops the next start', async () => {
    const file = join(dir, 'k.db')
    await run(Effect.void, dbLayer(file, 'migrate'))
    const raw = new Database(file)
    raw.run('PRAGMA foreign_keys = OFF')
    raw.run(
      "INSERT INTO conversations (id, channel, agent, room, thread_root, kind, style, access) VALUES (1, 'c', 'a', 'v', '', 'dm', 'timeline', 'user')",
    )
    raw.run(
      "INSERT INTO inbound_messages (conversation_id, platform_message_id, sender, mentioned, body, received_at, turn_id) VALUES (1, 'm', 's', 0, 'b', 0, 999)",
    )
    const rowid = raw
      .query<{ rowid: number }, []>('SELECT max(rowid) AS rowid FROM inbound_messages')
      .get()?.rowid
    raw.close()
    const exit = await Effect.runPromiseExit(
      Effect.void.pipe(Effect.provide(dbLayer(file, 'check'))),
    )
    if (!Exit.isFailure(exit)) throw new Error('start succeeded')
    const seen = Cause.pretty(exit.cause)
    expect(seen).toContain('ForeignKeyViolations')
    expect(seen).toContain('inbound_messages')
    expect(seen).toContain(`rowid ${rowid}`)
    expect(seen).toContain('turns')
  })

  test('a table-rebuild migration passes over rows that reference the rebuilt table', async () => {
    const file = join(dir, 'k.db')
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO turns (id, session_id) VALUES (1, 's')`
        yield* sql`INSERT INTO inbound_messages (id, turn_id) VALUES (1, 1)`
      }),
      dbLayer(file, 'migrate', [fixture('migrations-v1')]),
    )
    const after = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const ddl = yield* sql<{ sql: string }>`SELECT sql FROM sqlite_master WHERE name = 'turns'`
        const refs = yield* sql<{ turn_id: number }>`SELECT turn_id FROM inbound_messages`
        const target = yield* sql<{ table: string }>`PRAGMA foreign_key_list(inbound_messages)`
        return {
          ddl: ddl[0]?.sql,
          refs: refs.map((r) => r.turn_id),
          target: target.map((r) => r.table),
        }
      }),
      dbLayer(file, 'migrate', [fixture('migrations-v2')]),
    )
    expect(after.ddl).toContain('UNIQUE')
    expect(after.refs).toEqual([1])
    expect(after.target).toEqual(['turns'])
  })
})

const failure = async (file: string, mode: 'check' | 'migrate') => {
  const exit = await Effect.runPromiseExit(Effect.void.pipe(Effect.provide(dbLayer(file, mode))))
  if (!Exit.isFailure(exit)) return undefined
  return Cause.pretty(exit.cause)
}
const edit = (file: string, sql: string) => {
  const raw = new Database(file)
  raw.run(sql)
  raw.close()
}

describe('dbLayer check', () => {
  test('a DB the code has fully applied passes the check', async () => {
    const file = join(dir, 'k.db')
    await run(Effect.void, dbLayer(file, 'migrate'))
    expect(await failure(file, 'check')).toBeUndefined()
  })

  test('a missing DB is all pending and the check creates no table', async () => {
    const file = join(dir, 'k.db')
    const seen = await failure(file, 'check')
    expect(seen).toContain('SchemaMismatch')
    expect(seen).toContain('pending')
    expect(seen).toContain('kurumi migrate')
    expect(seen).toContain('kurumi update')
    const raw = new Database(file)
    expect(raw.query("select count(*) as n from sqlite_master where type = 'table'").get()).toEqual(
      {
        n: 0,
      },
    )
    raw.close()
  })

  test('migrate mode applies what is pending', async () => {
    const file = join(dir, 'k.db')
    expect(await failure(file, 'check')).toContain('pending')
    expect(await failure(file, 'migrate')).toBeUndefined()
    expect(await failure(file, 'check')).toBeUndefined()
  })

  test('a migration the code does not know and one whose content changed are reported by package', async () => {
    const file = join(dir, 'k.db')
    await run(Effect.void, dbLayer(file, 'migrate'))
    edit(
      file,
      "insert into __drizzle_migrations_instance (hash, created_at, name) values ('h', 1, '20990101000000_from_the_future')",
    )
    const unknown = await failure(file, 'check')
    expect(unknown).toContain('__drizzle_migrations_instance')
    expect(unknown).toContain('20990101000000_from_the_future')
    expect(await failure(file, 'migrate')).toContain('20990101000000_from_the_future')

    edit(file, "delete from __drizzle_migrations_instance where hash = 'h'")
    edit(file, "update __drizzle_migrations_agent_runtime set hash = 'edited'")
    const changed = await failure(file, 'check')
    expect(changed).toContain('changed since applied')
    expect(changed).toContain('__drizzle_migrations_agent_runtime')
    expect(changed).not.toContain('__drizzle_migrations_instance')
  })
})
