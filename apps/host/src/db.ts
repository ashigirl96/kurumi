import { SqliteClient } from '@effect/sql-sqlite-bun'
import { agentRuntimeMigrations } from '@kurumi/agent-runtime/migrations'
import { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { Data, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

export type PackageMigrations = {
  readonly migrationsFolder: string
  readonly migrationsTable: string
}

// パッケージをまたぐ外部キーとトランザクションは使わず、並びの順に依らずに当てられるようにする。
export const packageMigrations: readonly PackageMigrations[] = [agentRuntimeMigrations]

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

export class DatabaseLocked extends Data.TaggedError('DatabaseLocked')<{
  readonly cause: unknown
}> {
  override get message() {
    return 'another Kurumi process holds the database lock'
  }
}

// 接続の既定の WAL 切り替えを止めて、EXCLUSIVE を先に設定する。逆の順序だと 2 つ目の接続も開けてしまう。
const takeExclusiveLock = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`PRAGMA locking_mode = EXCLUSIVE`
    yield* sql`PRAGMA journal_mode = WAL`
  }).pipe(
    Effect.mapError((e) =>
      e.reason._tag === 'LockTimeoutError' ? new DatabaseLocked({ cause: e }) : e,
    ),
  )

// 接続は回収されると閉じて lock を手放すので、呼び出し側が処理を握っていなくても、層が生きている間は参照を残す。
const heldClients = new Set<SqlClient.SqlClient>()

const startup = (migrations: readonly PackageMigrations[]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    heldClients.add(sql)
    yield* Effect.addFinalizer(() => Effect.sync(() => heldClients.delete(sql)))
    yield* takeExclusiveLock(sql)
    // 関所が先に書くツール呼び出しの記録を、電源断で失わないため。
    yield* sql`PRAGMA synchronous = FULL`
    // 外部キーが切れている間に流す。表の作り直しは、参照する行があると外部キーが有効なままでは失敗する。
    const db = yield* Drizzle.makeWithDefaults()
    for (const m of migrations) yield* migrate(db, m)
    yield* sql`PRAGMA foreign_keys = ON`
    const rows = yield* sql<ForeignKeyViolation>`PRAGMA foreign_key_check`
    if (rows.length > 0) yield* new ForeignKeyViolations({ rows })
  })

// bun:sqlite と違い、Effect SQL はトランザクションを終わるまで排他で握るので、中で SQL 以外を待つと全部の書き込みが止まる。
export const dbLayer = (
  filename: string,
  migrations: readonly PackageMigrations[] = packageMigrations,
) =>
  AgentRuntimeDb.layer.pipe(
    Layer.provideMerge(Layer.effectDiscard(startup(migrations))),
    Layer.provideMerge(SqliteClient.layer({ filename, disableWAL: true, busyTimeout: '0 millis' })),
  )
