import { Database } from 'bun:sqlite'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { ledgerPath } from './credentials/ledger.ts'
import { instanceDbPath, instanceNames } from './paths.ts'

const backupsOf = (home: string) => join(home, 'backups')

const stampOf = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replaceAll(/[-:]/g, '')

/** 台帳と、すべての Instance の DB を写す。どの更新の前のものかを名前に残す。 */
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
    for (const name of instanceNames(home)) {
      const source = instanceDbPath(home, name)
      if (!existsSync(source)) continue
      mkdirSync(join(dir, 'instances', name), { recursive: true })
      const db = new Database(source)
      try {
        db.run('VACUUM INTO ?', [join(dir, 'instances', name, 'kurumi.db')])
      } finally {
        db.close()
      }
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

/** `commit` へ入れる最初の backup。流し直しの backup と違い、その commit のマイグレーションの前の DB を持つ。 */
export const firstBackupTo = (home: string, commit: string) => {
  const name = oldestTo(sortedNames(home), commit)
  return name === undefined ? undefined : join(backupsOf(home), name)
}

/** 新しい `keep` 個と、`targets` のそれぞれへ入れる最初の backup を残す。 */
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
