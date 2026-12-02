import { Database } from 'bun:sqlite'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { ledgerPath } from './credentials/ledger.ts'
import { connectionsDbPath, instanceDbPath, instanceNames } from './paths.ts'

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
    if (existsSync(ledgerPath(home))) copyFileSync(ledgerPath(home), join(dir, 'credentials.json'))
    // 保管の封は鍵がなければ開けない。鍵は Kurumi Home の外にあり、backup には入れない。
    if (existsSync(connectionsDbPath(home)))
      vacuumInto(connectionsDbPath(home), join(dir, 'connections.db'))
    for (const name of instanceNames(home)) {
      const source = instanceDbPath(home, name)
      if (!existsSync(source)) continue
      mkdirSync(join(dir, 'instances', name), { recursive: true })
      vacuumInto(source, join(dir, 'instances', name, 'kurumi.db'))
    }
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
  return dir
}

export const restoreLedger = (home: string, backup: string) => {
  if (existsSync(join(backup, 'credentials.json')))
    copyFileSync(join(backup, 'credentials.json'), ledgerPath(home))
}

/** backup が保管を持たないなら、その後に作られた保管を消す。鍵は触らない */
export const restoreStore = (home: string, backup: string) => {
  const target = connectionsDbPath(home)
  for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true })
  if (existsSync(join(backup, 'connections.db')))
    copyFileSync(join(backup, 'connections.db'), target)
  else rmSync(target, { force: true })
}

export const restoreDatabases = (home: string, backup: string) => {
  const dir = join(backup, 'instances')
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const target = instanceDbPath(home, name)
    for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true })
    copyFileSync(join(dir, name, 'kurumi.db'), target)
  }
}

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
