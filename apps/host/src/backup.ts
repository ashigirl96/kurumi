import { FFIType, dlopen } from 'bun:ffi'
import { Database } from 'bun:sqlite'
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { connectionsDbPath, dbPath } from './paths.ts'

const vacuumInto = (source: string, target: string) => {
  const db = new Database(source)
  try {
    db.run('VACUUM INTO ?', [target])
  } finally {
    db.close()
  }
}

const backupsOf = (home: string) => join(home, 'backups')

const stampOf = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replaceAll(/[-:]/g, '')

export const createBackup = (
  home: string,
  { now, previous, commit }: { now: number; previous: string | undefined; commit: string },
) => {
  const base = join(backupsOf(home), `${stampOf(now)}-${previous ?? 'none'}-to-${commit}`)
  let dir = base
  for (let n = 2; existsSync(dir); n++) dir = `${base}-${n}`
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    // 保管の封は鍵がなければ開けない。鍵は Kurumi Home の外にあり、backup には入れない。
    if (existsSync(connectionsDbPath(home)))
      vacuumInto(connectionsDbPath(home), connectionsDbPath(dir))
    if (existsSync(dbPath(home))) vacuumInto(dbPath(home), dbPath(dir))
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
  return dir
}

// macOS の fsync はドライブのキャッシュまでしか送らない。Bun の fsyncSync も fsync なので、F_FULLFSYNC を直に呼ぶ。
const F_FULLFSYNC = 51
const libSystem =
  process.platform === 'darwin'
    ? dlopen('/usr/lib/libSystem.B.dylib', {
        fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      }).symbols
    : undefined

const durableSync = (fd: number, path: string) => {
  if (libSystem === undefined) return fsyncSync(fd)
  if (libSystem.fcntl(fd, F_FULLFSYNC) !== 0) throw new Error(`F_FULLFSYNC failed: ${path}`)
}

const syncPath = (path: string) => {
  const fd = openSync(path, constants.O_RDONLY)
  try {
    durableSync(fd, path)
  } finally {
    closeSync(fd)
  }
}

const restoreFile = (target: string, source: string) => {
  for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true })
  if (existsSync(source)) {
    copyFileSync(source, target)
    syncPath(target)
  } else rmSync(target, { force: true })
  // 消した -wal が電源断で戻ると、次に開いたときに戻した本体へ古いページを重ねるので、ディレクトリも同期する。
  syncPath(dirname(target))
}

/** backup が保管を持たないなら、その後に作られた保管を消す。鍵は触らない */
export const restoreStore = (home: string, backup: string) =>
  restoreFile(connectionsDbPath(home), connectionsDbPath(backup))

export const restoreDatabase = (home: string, backup: string) =>
  restoreFile(dbPath(home), dbPath(backup))

const targetOf = (name: string) => /-to-([0-9a-f]{40})(-\d+)?$/.exec(name)?.[1]

// 名前の先頭が UTC の時刻なので、名前の順が古い順になる。
const sortedNames = (home: string) =>
  existsSync(backupsOf(home)) ? readdirSync(backupsOf(home)).toSorted() : []

const oldestTo = (names: readonly string[], commit: string) =>
  names.find((name) => targetOf(name) === commit)

// 流し直しの backup と違い、最初のものだけがその commit の移行の前の DB を持つ。
export const firstBackupTo = (home: string, commit: string) => {
  const name = oldestTo(sortedNames(home), commit)
  return name === undefined ? undefined : join(backupsOf(home), name)
}

export const pruneBackups = (home: string, targets: readonly string[], keep = 3) => {
  const names = sortedNames(home)
  const kept = new Set([
    ...names.slice(-keep),
    ...targets.flatMap((target) => oldestTo(names, target) ?? []),
  ])
  const removed = names.filter((name) => !kept.has(name))
  for (const name of removed) rmSync(join(backupsOf(home), name), { recursive: true, force: true })
  return removed
}
