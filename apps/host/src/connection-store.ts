import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, linkSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import { KeyFileMalformed, createKey, readKey } from '@kurumi/connections/key'
import { connectionsMigrations } from '@kurumi/connections/migrations'
import { storeMeta } from '@kurumi/connections/schema'
import { seal, unseal } from '@kurumi/connections/seal'
import { ConnectionStore, StoreError, migrationProblems } from '@kurumi/connections/store'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { Data, Effect, Layer } from 'effect'

import { SchemaMismatch } from './db.ts'
import type { KurumiHome, Places } from './home.ts'
import { connectionsDbPath } from './paths.ts'
import { UserError } from './user-error.ts'

export class StoreRefused extends Data.TaggedError('StoreRefused')<{ readonly message: string }> {}

type Mode = 'open' | 'create' | 'migrate'

const keyCheckAad = 'store:key-check'

// 鍵が Kurumi Home の中にあると、Kurumi Home だけの写しに鍵が付いてくる。symlink を辿った実体で比べる。
const canonical = (path: string): string => {
  const full = resolve(path)
  return existsSync(full) ? realpathSync(full) : join(canonical(dirname(full)), basename(full))
}

const keyInsideHome = (home: string, keyFile: string) => {
  const rel = relative(canonical(home), canonical(keyFile))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..')
}

const createStoreFile = (file: string, key: Buffer, homeId: string) => {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const sqlite = new Database(temp, { create: true })
  try {
    sqlite.run('PRAGMA journal_mode = WAL')
    const db = drizzle({ client: sqlite })
    migrate(db, connectionsMigrations)
    db.insert(storeMeta)
      .values({ id: 1, keyCheck: seal(key, keyCheckAad, homeId) })
      .run()
  } finally {
    sqlite.close()
  }
  chmodSync(temp, 0o600)
  // 上書きしない形で現すので、同時に作った片方だけが残り、`key_check` の無い保管は現れない。
  try {
    linkSync(temp, file)
  } catch (e) {
    if (!(e instanceof Error && 'code' in e && e.code === 'EEXIST')) throw e
  } finally {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${temp}${suffix}`, { force: true })
  }
}

const acquire = (home: KurumiHome, places: Places, mode: Mode) => {
  const file = connectionsDbPath(home.path)
  const keyFile = join(places.keys, `${home.id}.key`)
  const refused = (why: string) =>
    new StoreRefused({ message: `${why} (store: ${file}, key: ${keyFile})` })
  if (keyInsideHome(home.path, keyFile))
    throw refused(
      'the key file is inside the Kurumi Home, so a copy of the home would carry the key',
    )
  // 保管が先に現れるので、保管を見てから鍵を読む。逆に読むと、作っている最中の鍵を無いと見る。
  const exists = existsSync(file)
  let key: Buffer | undefined
  let malformed = false
  try {
    key = readKey(keyFile)
  } catch (e) {
    if (!(e instanceof KeyFileMalformed)) throw e
    malformed = true
  }
  if (!exists) {
    if (mode === 'open')
      throw refused('no connection store yet; run kurumi migrate (kurumi update in production)')
    if (malformed)
      throw refused('the key file is not a 32-byte hex key, and no store exists to replace')
    key ??= createKey(keyFile)
    createStoreFile(file, key, home.id)
  }
  if (key === undefined)
    throw refused(
      `the connection store exists but its key file is ${malformed ? 'malformed' : 'missing'}; restore the key file`,
    )
  const sqlite = new Database(file)
  try {
    sqlite.run('PRAGMA busy_timeout = 5000')
    const db = drizzle({ client: sqlite })
    if (mode === 'migrate') migrate(db, connectionsMigrations)
    const problems = migrationProblems(sqlite)
    if (problems.pending.length + problems.changed.length + problems.unknown.length > 0)
      throw new SchemaMismatch({ problems: [problems] })
    const meta = db.select().from(storeMeta).all()[0]
    const opened = (() => {
      try {
        return meta && unseal(key, keyCheckAad, meta.keyCheck)
      } catch {
        return undefined
      }
    })()
    if (opened !== home.id)
      throw refused(
        'the connection store cannot be opened with the key file; restore the right key file',
      )
    return { sqlite, db, key }
  } catch (e) {
    sqlite.close()
    throw e
  }
}

/** 鍵の表は、保管があれば鍵が必ずあるという 1 つの約束から出る。作るのは `create` と `migrate` だけ */
export const storeLayer = (
  home: KurumiHome,
  places: Places,
  mode: Mode,
): Layer.Layer<ConnectionStore, StoreRefused | SchemaMismatch> =>
  Layer.effect(
    ConnectionStore,
    Effect.acquireRelease(
      Effect.suspend(() => {
        try {
          const { db, key } = acquire(home, places, mode)
          return Effect.succeed({ db, key })
        } catch (e) {
          if (e instanceof StoreRefused || e instanceof SchemaMismatch) return Effect.fail(e)
          throw e
        }
      }),
      ({ db }) => Effect.sync(() => db.$client.close()),
    ),
  )

/** 失敗は、命令が利用者に見せる UserError に直す */
export const withStore = async <A, E>(
  home: KurumiHome,
  places: Places,
  mode: Mode,
  effect: Effect.Effect<A, E, ConnectionStore>,
): Promise<A> => {
  try {
    return await Effect.runPromise(effect.pipe(Effect.provide(storeLayer(home, places, mode))))
  } catch (e) {
    if (e instanceof StoreRefused) throw new UserError(e.message)
    // 書く操作の本体が投げたものは、StoreError で包まれて届く。
    if (e instanceof StoreError && e.cause instanceof Error) throw e.cause
    throw e
  }
}

/** 保管が無ければ鍵とともに作り、migration を当てる。`kurumi migrate` と `kurumi update` が呼ぶ */
export const migrateStore = (home: KurumiHome, places: Places) =>
  withStore(home, places, 'migrate', Effect.void)

/** 鍵を要らない読み取り。補完と一覧の名前に使う。保管が開けなければ空 */
export const connectionNames = (home: string): Map<string, string> => {
  const file = connectionsDbPath(home)
  if (!existsSync(file)) return new Map()
  const sqlite = new Database(file, { readonly: true })
  try {
    return new Map(
      sqlite
        .query<{ id: string; name: string }, []>('SELECT id, name FROM connections')
        .all()
        .map((r) => [r.id, r.name]),
    )
  } catch {
    return new Map()
  } finally {
    sqlite.close()
  }
}
