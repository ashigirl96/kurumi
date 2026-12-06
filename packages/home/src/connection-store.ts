import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import { KeyFileMalformed, createKey, readKey } from '@kurumi/connections/key'
import { connectionsMigrations } from '@kurumi/connections/migrations'
import { storeMeta } from '@kurumi/connections/schema'
import { seal, unseal } from '@kurumi/connections/seal'
import {
  ConnectionStore,
  StoreError,
  discardSealed,
  migrationProblems,
} from '@kurumi/connections/store'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { Data, Effect, Layer } from 'effect'

import { SchemaMismatch, durablePragmas } from './db-layer.ts'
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

const keyFileOf = (home: KurumiHome, places: Places) => join(places.keys, `${home.id}.key`)

// 起動の失敗は 1 行目だけが表に出るので、抜け道は 1 行に収める。
const ways = (keyFile: string) =>
  `restore the key file at ${keyFile}, or run kurumi connection discard-credentials --yes to drop every stored credential (names, destinations and assignments stay; enter each value again with kurumi connection replace)`

const refuseKeyInsideHome = (home: KurumiHome, keyFile: string) => {
  if (keyInsideHome(home.path, keyFile))
    throw new StoreRefused({
      message: `the key file ${keyFile} is inside the Kurumi Home ${home.path}, so a copy of the home would carry the key; point KURUMI_USER_HOME outside the home`,
    })
}

/** 保管の有無によらず、鍵の置き場を確かめる。読み取りの命令が、保管の無い所でも同じ設定を断るために使う */
export const assertKeyOutsideHome = (home: KurumiHome, places: Places) => {
  try {
    refuseKeyInsideHome(home, keyFileOf(home, places))
  } catch (e) {
    if (e instanceof StoreRefused) throw new UserError(e.message)
    throw e
  }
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

// macOS の SQLite は、開いた DB の別の名前が消えるとその接続を SQLITE_IOERR_VNODE で断る。期限は、消す前に落ちた作り手の名前が残るときのため。
const waitForCreatorsTemp = async (file: string) => {
  const deadline = Date.now() + 5_000
  while (statSync(file).nlink > 1 && Date.now() < deadline) await Bun.sleep(10)
}

const openForWrite = (file: string) => {
  const sqlite = new Database(file)
  sqlite.run('PRAGMA busy_timeout = 5000')
  for (const pragma of durablePragmas) sqlite.run(pragma)
  return sqlite
}

const acquire = async (home: KurumiHome, places: Places, mode: Mode) => {
  const file = connectionsDbPath(home.path)
  const keyFile = keyFileOf(home, places)
  const refused = (why: string) =>
    new StoreRefused({ message: `${why} (store: ${file}, key: ${keyFile})` })
  refuseKeyInsideHome(home, keyFile)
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
      `the connection store exists but its key file is ${malformed ? 'malformed' : 'missing'}; ${ways(keyFile)}`,
    )
  await waitForCreatorsTemp(file)
  const sqlite = openForWrite(file)
  try {
    // backup から戻したファイルは WAL ではないので、開くたびに確かめる。
    sqlite.run('PRAGMA journal_mode = WAL')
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
      throw refused(`the connection store cannot be opened with the key file; ${ways(keyFile)}`)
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
      Effect.promise(() =>
        acquire(home, places, mode).then(
          ({ db, key }) => Effect.succeed({ db, key }),
          (e: unknown) => {
            if (e instanceof StoreRefused || e instanceof SchemaMismatch) return Effect.fail(e)
            throw e
          },
        ),
      ).pipe(Effect.flatten),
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

export type Run = <A, E>(effect: Effect.Effect<A, E, ConnectionStore>) => Promise<A>

/** Promise の本体の中から、保管の Effect を 1 つずつ流す。本体が投げたものは、そのまま届く */
export const withStoreRun = <A>(
  home: KurumiHome,
  places: Places,
  mode: Mode,
  body: (run: Run) => Promise<A>,
): Promise<A> =>
  withStore(
    home,
    places,
    mode,
    Effect.gen(function* () {
      const store = yield* ConnectionStore
      const run: Run = (effect) =>
        Effect.runPromise(effect.pipe(Effect.provideService(ConnectionStore, store)))
      return yield* Effect.tryPromise({
        try: () => body(run),
        catch: (cause) => new StoreError({ cause }),
      })
    }),
  )

/** 保管が無ければ鍵とともに作り、migration を当てる */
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

/**
 * 古い鍵なしで開く、ただ 1 つの道。全部の Credential を捨て、新しい鍵で `key_check` を書き直す。
 * 鍵のファイルは commit の前に置き換えるので、途中で落ちると「鍵が合わない」形になり、流し直すと収束する。
 */
export const discardCredentials = (home: KurumiHome, places: Places): number => {
  const file = connectionsDbPath(home.path)
  const keyFile = keyFileOf(home, places)
  refuseKeyInsideHome(home, keyFile)
  if (!existsSync(file)) return 0
  const sqlite = openForWrite(file)
  try {
    const problems = migrationProblems(sqlite)
    if (problems.pending.length + problems.changed.length + problems.unknown.length > 0)
      throw new SchemaMismatch({ problems: [problems] })
    const key = randomBytes(32)
    sqlite.run('BEGIN IMMEDIATE')
    try {
      const db = drizzle({ client: sqlite })
      const changes = discardSealed(db)
      const keyCheck = seal(key, keyCheckAad, home.id)
      db.insert(storeMeta)
        .values({ id: 1, keyCheck })
        .onConflictDoUpdate({ target: storeMeta.id, set: { keyCheck } })
        .run()
      mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
      const temp = `${keyFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      try {
        writeFileSync(temp, `${key.toString('hex')}\n`, { mode: 0o600 })
        renameSync(temp, keyFile)
      } finally {
        rmSync(temp, { force: true })
      }
      sqlite.run('COMMIT')
      return changes
    } catch (e) {
      if (sqlite.inTransaction) sqlite.run('ROLLBACK')
      throw e
    }
  } finally {
    sqlite.close()
  }
}
