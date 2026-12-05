import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { dbPath } from '@kurumi/home/paths'

import { createBackup, restoreDatabase } from './backup.ts'

const writeDb = (path: string, value: string) => {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.run('create table if not exists t (v text)')
  db.run('delete from t')
  db.run('insert into t values (?)', [value])
  db.close()
}

const readDb = (path: string) => {
  const db = new Database(path, { readonly: true })
  const row = db.query<{ v: string }, []>('select v from t').get()
  db.close()
  return row?.v
}

test('restoreDatabase puts the backed-up DB back, ignoring files Finder leaves in the backup', () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-backup-'))
  writeDb(dbPath(home), 'before')
  const backup = createBackup(home, {
    now: 0,
    previous: undefined,
    commit: 'a'.repeat(40),
  })
  writeFileSync(join(backup, '.DS_Store'), '')
  writeDb(dbPath(home), 'after')

  restoreDatabase(home, backup)

  expect(readDb(dbPath(home))).toBe('before')
  rmSync(home, { recursive: true, force: true })
})

test('restoreDatabase removes a DB created after a backup that had none', () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-backup-'))
  const backup = createBackup(home, {
    now: 0,
    previous: undefined,
    commit: 'a'.repeat(40),
  })
  writeDb(dbPath(home), 'after')

  restoreDatabase(home, backup)

  expect(existsSync(dbPath(home))).toBe(false)
  rmSync(home, { recursive: true, force: true })
})
