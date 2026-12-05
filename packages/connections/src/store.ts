import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'

import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { Context, Data, Effect } from 'effect'

import { connectionsMigrations } from './migrations.ts'
import type { Connection, Credential, Routes } from './model.ts'
import { connectionAad, readOAuth } from './oauth-refresh.ts'
import { connections, oauthClients } from './schema.ts'
import { seal, unseal } from './seal.ts'

export type StoreDb = SQLiteBunDatabase & { readonly $client: Database }

export class ConnectionStore extends Context.Service<
  ConnectionStore,
  { readonly db: StoreDb; readonly key: Buffer }
>()('@kurumi/connections/ConnectionStore') {}

export class StoreError extends Data.TaggedError('StoreError')<{ readonly cause: unknown }> {
  override get message() {
    return `connection store failed: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`
  }
}
export class NameTaken extends Data.TaggedError('NameTaken')<{ readonly name: string }> {}
export class NoSuchConnection extends Data.TaggedError('NoSuchConnection')<{
  readonly name: string
}> {}
export class AccountChanged extends Data.TaggedError('AccountChanged')<{
  readonly name: string
}> {}
export class ConnectionUnavailable extends Data.TaggedError('ConnectionUnavailable')<{
  readonly reason: 'missing' | 'stopped' | 'reconnect'
}> {}

type S<A, E = never> = Effect.Effect<A, E | StoreError, ConnectionStore>

const sync = <A>(use: (store: { db: StoreDb; key: Buffer }) => A): S<A> =>
  Effect.gen(function* () {
    const store = yield* ConnectionStore
    return yield* Effect.try({ try: () => use(store), catch: (cause) => new StoreError({ cause }) })
  })

type Row = typeof connections.$inferSelect

// MCP の行は DB の移行で消す。残った routes.mcp は無いものとして読む
const withoutMcp = (routes: Routes): Routes => {
  const { mcp: _mcp, ...rest } = routes as Routes & { mcp?: unknown }
  return rest
}

export const publicOf = (row: Row): Connection => ({
  id: row.id,
  name: row.name,
  service: row.service,
  account: row.account,
  model: row.model,
  state: row.state,
  destinations: row.destinations,
  routes: withoutMcp(row.routes),
  verify: row.verify,
  ...(row.oauthClient !== null && {
    oauth: { client: row.oauthClient, scope: row.oauthScope ?? '' },
  }),
})

export const listConnections: S<readonly Connection[]> = sync(({ db }) =>
  db.select().from(connections).orderBy(connections.name).all().map(publicOf),
)

export const findConnection = (by: { id: string } | { name: string }): S<Connection | undefined> =>
  sync(({ db }) => {
    const [row] = db
      .select()
      .from(connections)
      .where('id' in by ? eq(connections.id, by.id) : eq(connections.name, by.name))
      .all()
    return row && publicOf(row)
  })

const isCredential = (value: unknown): value is Credential =>
  typeof value === 'object' &&
  value !== null &&
  Object.values(value).every((v) => typeof v === 'string')

/** 状態が `usable` のときだけ開封して返す。Credential の要らない Connection は null。OAuth の Connection は、期限切れなら更新してから返す */
export const readCredential = (id: string): S<Credential | null, ConnectionUnavailable> =>
  Effect.gen(function* () {
    const { db, key } = yield* ConnectionStore
    const [row] = yield* sync(() =>
      db.select().from(connections).where(eq(connections.id, id)).all(),
    )
    if (!row) return yield* new ConnectionUnavailable({ reason: 'missing' })
    if (row.oauthClient !== null) {
      const read = yield* Effect.tryPromise({
        try: () => readOAuth({ db, key }, id),
        catch: (cause) => new StoreError({ cause }),
      })
      return read.kind === 'credential'
        ? read.credential
        : yield* new ConnectionUnavailable({ reason: read.reason })
    }
    if (row.state !== 'usable') return yield* new ConnectionUnavailable({ reason: row.state })
    const sealed = row.credential
    if (sealed === null) return null
    return yield* Effect.try({
      try: () => {
        const value = unseal(key, connectionAad(row.name), sealed)
        if (!isCredential(value))
          throw new Error('the sealed credential is not a record of strings')
        return value
      },
      catch: (cause) => new StoreError({ cause }),
    })
  })

export type NewConnection = Pick<Connection, 'name' | 'service' | 'destinations' | 'routes'> &
  Partial<Pick<Connection, 'id' | 'account' | 'model' | 'verify'>>

export const isUniqueViolation = (e: unknown): boolean =>
  e instanceof Error &&
  (('code' in e && e.code === 'SQLITE_CONSTRAINT_UNIQUE') ||
    (e.cause !== undefined && isUniqueViolation(e.cause)))

/** 名前の重複は、2 つの命令が同時でも、一意制約が 1 つに決める */
export const addConnection = (
  input: NewConnection,
  credential: Credential | null,
): S<Connection, NameTaken> =>
  Effect.gen(function* () {
    const { db, key } = yield* ConnectionStore
    const now = new Date()
    return yield* Effect.try({
      try: () => {
        const [row] = db
          .insert(connections)
          .values({
            id: input.id ?? randomUUID(),
            name: input.name,
            service: input.service,
            account: input.account ?? null,
            model: input.model ?? false,
            destinations: input.destinations,
            routes: input.routes,
            verify: input.verify ?? null,
            credential: credential && seal(key, connectionAad(input.name), credential),
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .all()
        if (!row) throw new Error('the insert returned no row')
        return publicOf(row)
      },
      catch: (cause) =>
        isUniqueViolation(cause) ? new NameTaken({ name: input.name }) : new StoreError({ cause }),
    })
  })

/**
 * 止めた Connection は止めたままにし、それ以外は使える状態に戻す。
 * 前のアカウントがあれば、同じアカウントの値だけを受ける（前が null なら比べず、答えたアカウントを覚える）。
 */
export const replaceCredential = (
  name: string,
  credential: Credential,
  account: string | null,
): S<Connection, NoSuchConnection | AccountChanged> =>
  Effect.gen(function* () {
    const { db, key } = yield* ConnectionStore
    const row = yield* sync(
      () =>
        db
          .update(connections)
          .set({
            credential: seal(key, connectionAad(name), credential),
            state: sql`CASE WHEN ${connections.state} = 'stopped' THEN 'stopped' ELSE 'usable' END`,
            account: sql`coalesce(${account}, ${connections.account})`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(connections.name, name),
              account === null
                ? isNull(connections.account)
                : or(isNull(connections.account), eq(connections.account, account)),
            ),
          )
          .returning()
          .all()[0],
    )
    if (row) return publicOf(row)
    const existing = yield* findConnection({ name })
    return yield* existing ? new AccountChanged({ name }) : new NoSuchConnection({ name })
  })

/** 止めるのは、どの状態からでも。再開は、止めた Connection だけを使える状態に戻す。何度流しても同じ */
/** 鍵を失ったときに、封じた Credential を全部捨てる。値を持っていた Connection は再接続が要る。その数を返す */
export const discardSealed = (db: SQLiteBunDatabase): number => {
  const { changes } = db
    .update(connections)
    .set({ state: 'reconnect', updatedAt: new Date() })
    .where(isNotNull(connections.credential))
    .run()
  db.update(connections).set({ credential: null }).run()
  db.update(oauthClients).set({ secret: null }).where(eq(oauthClients.isPublic, false)).run()
  return changes
}

export const setStopped = (name: string, stopped: boolean): S<Connection, NoSuchConnection> =>
  Effect.gen(function* () {
    const { db } = yield* ConnectionStore
    const row = yield* sync(() => {
      const where = stopped
        ? eq(connections.name, name)
        : and(eq(connections.name, name), eq(connections.state, 'stopped'))
      const [changed] = db
        .update(connections)
        .set({ state: stopped ? 'stopped' : 'usable', updatedAt: new Date() })
        .where(where)
        .returning()
        .all()
      return changed ?? db.select().from(connections).where(eq(connections.name, name)).all()[0]
    })
    return row ? publicOf(row) : yield* new NoSuchConnection({ name })
  })

export const removeConnection = (name: string): S<void, NoSuchConnection> =>
  Effect.gen(function* () {
    const { db } = yield* ConnectionStore
    const removed = yield* sync(() =>
      db.delete(connections).where(eq(connections.name, name)).returning().all(),
    )
    if (removed.length === 0) yield* new NoSuchConnection({ name })
  })

/** 名前ではなく id で消す。同じ名前で利用者が作り直した Connection には触れない */
export const removeConnectionById = (id: string): S<boolean> =>
  sync(
    ({ db }) => db.delete(connections).where(eq(connections.id, id)).returning().all().length > 0,
  )

const busyWait = { totalMs: 10_000, stepMs: 25 }

const isBusy = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'SQLITE_BUSY'

/** busy_timeout は SQLite が同期で待ち、同じプロセスの別の接続を止めてしまうので、自分で間を空けて取り直す */
const begin = async (sqlite: Database) => {
  const deadline = Date.now() + busyWait.totalMs
  sqlite.run('PRAGMA busy_timeout = 0')
  try {
    for (;;) {
      try {
        sqlite.run('BEGIN IMMEDIATE')
        return
      } catch (e) {
        if (!isBusy(e) || Date.now() >= deadline) throw e
        await Bun.sleep(busyWait.stepMs)
      }
    }
  } finally {
    sqlite.run('PRAGMA busy_timeout = 5000')
  }
}

/**
 * 保管の書き込みロックを持ったまま body を走らせる。書く操作は、どれもこの中で終わる。
 * 入れ子で呼ばれたら、外のロックをそのまま使う。
 */
export const exclusive = <A>(body: () => Promise<A>): S<A> =>
  Effect.gen(function* () {
    const { db } = yield* ConnectionStore
    const sqlite = db.$client
    return yield* Effect.tryPromise({
      try: async () => {
        if (sqlite.inTransaction) return body()
        await begin(sqlite)
        try {
          const result = await body()
          sqlite.run('COMMIT')
          return result
        } catch (e) {
          sqlite.run('ROLLBACK')
          throw e
        }
      },
      catch: (cause) => (cause instanceof StoreError ? cause : new StoreError({ cause })),
    })
  })

/** migration の記録と、このコードが持つ migration の差 */
export const migrationProblems = (sqlite: Database) => {
  const table = connectionsMigrations.migrationsTable
  const expected = readMigrationFiles({ migrationsFolder: connectionsMigrations.migrationsFolder })
  const exists = sqlite
    .query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table)
  const applied = exists
    ? sqlite.query<{ name: string; hash: string }, []>(`SELECT name, hash FROM "${table}"`).all()
    : []
  const hashes = new Map(applied.map((r) => [r.name, r.hash]))
  const known = new Set(expected.map((e) => e.name))
  return {
    table,
    pending: expected.filter((e) => !hashes.has(e.name)).map((e) => e.name),
    changed: expected
      .filter((e) => hashes.has(e.name) && hashes.get(e.name) !== e.hash)
      .map((e) => e.name),
    unknown: applied.map((r) => r.name).filter((n) => !known.has(n)),
  }
}
