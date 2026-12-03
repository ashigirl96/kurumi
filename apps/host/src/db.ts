import { SqliteClient } from '@effect/sql-sqlite-bun'
import { agentRuntimeMigrations } from '@kurumi/agent-runtime/migrations'
import { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
import { settingsMigrations } from '@kurumi/settings/migrations'
import { SettingsDb } from '@kurumi/settings/store'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { Data, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

export type PackageMigrations = {
  readonly migrationsFolder: string
  readonly migrationsTable: string
}

// パッケージをまたぐ外部キーとトランザクションは使わず、並びの順に依らずに当てられるようにする。
export const packageMigrations: readonly PackageMigrations[] = [
  agentRuntimeMigrations,
  settingsMigrations,
]

type ForeignKeyViolation = {
  readonly table: string
  readonly rowid: number | null
  readonly parent: string
  readonly fkid: number
}

export class ForeignKeyViolations extends Data.TaggedError('ForeignKeyViolations')<{
  readonly rows: readonly ForeignKeyViolation[]
}> {
  override get message() {
    return this.rows
      .map((r) => `\n  ${r.table} rowid ${r.rowid} references a missing row in ${r.parent}`)
      .join('')
  }
}

type PackageProblems = {
  readonly table: string
  readonly pending: readonly string[]
  readonly unknown: readonly string[]
  readonly changed: readonly string[]
}

const list = (label: string, names: readonly string[]) =>
  names.length > 0 ? `\n  ${label}: ${names.join(', ')}` : ''

export class SchemaMismatch extends Data.TaggedError('SchemaMismatch')<{
  readonly problems: readonly PackageProblems[]
}> {
  override get message() {
    return [
      'the DB does not match this code',
      ...this.problems.map(
        (p) =>
          `\n${p.table}${list('pending', p.pending)}${list('unknown to this code', p.unknown)}${list('changed since applied', p.changed)}`,
      ),
      '\napply the migrations with kurumi migrate in development, or kurumi update in production',
    ].join('')
  }
}

const checkSchema = (migrations: readonly PackageMigrations[]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const problems: PackageProblems[] = []
    for (const m of migrations) {
      const expected = readMigrationFiles({ migrationsFolder: m.migrationsFolder })
      const exists = yield* sql<{
        name: string
      }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${m.migrationsTable}`
      const applied =
        exists.length === 0
          ? []
          : yield* sql.unsafe<{ name: string; hash: string }>(
              `SELECT name, hash FROM "${m.migrationsTable}"`,
            )
      const hashes = new Map(applied.map((r) => [r.name, r.hash]))
      const pending = expected.filter((e) => !hashes.has(e.name)).map((e) => e.name)
      const changed = expected
        .filter((e) => hashes.has(e.name) && hashes.get(e.name) !== e.hash)
        .map((e) => e.name)
      const known = new Set(expected.map((e) => e.name))
      const unknown = applied.map((r) => r.name).filter((n) => !known.has(n))
      if (pending.length + changed.length + unknown.length > 0)
        problems.push({ table: m.migrationsTable, pending, unknown, changed })
    }
    if (problems.length > 0) yield* new SchemaMismatch({ problems })
  })

// macOS の SQLite は、WAL では既定を NORMAL にし、fsync も記録面まで書かせないので、入れ替えた refresh token や関所が先に書くツール呼び出しの記録を電源断で失わないよう明示する。
export const durablePragmas = ['PRAGMA synchronous = FULL', 'PRAGMA fullfsync = ON'] as const

export type DbMode = 'check' | 'migrate'

const startup = (mode: DbMode, migrations: readonly PackageMigrations[]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    for (const pragma of durablePragmas) yield* sql.unsafe(pragma)
    if (mode === 'migrate') {
      // 表の作り直しは、参照される行があると外部キーが有効なままでは失敗するので、有効にする前に流す。
      const db = yield* Drizzle.makeWithDefaults()
      for (const m of migrations) yield* migrate(db, m)
    }
    yield* checkSchema(migrations)
    yield* sql`PRAGMA foreign_keys = ON`
    const rows = yield* sql<ForeignKeyViolation>`PRAGMA foreign_key_check`
    if (rows.length > 0) yield* new ForeignKeyViolations({ rows })
  })

// bun:sqlite と違い、Effect SQL はトランザクションを終わるまで排他で握るので、中で SQL 以外を待つと全部の書き込みが止まる。
export const dbLayer = (
  filename: string,
  mode: DbMode,
  migrations: readonly PackageMigrations[] = packageMigrations,
) =>
  Layer.mergeAll(AgentRuntimeDb.layer, SettingsDb.layer).pipe(
    Layer.provideMerge(Layer.effectDiscard(startup(mode, migrations))),
    Layer.provideMerge(SqliteClient.layer({ filename, busyTimeout: '5 seconds' })),
  )

export const migrateDb = (filename: string) =>
  Effect.runPromise(Effect.void.pipe(Effect.provide(dbLayer(filename, 'migrate'))))
