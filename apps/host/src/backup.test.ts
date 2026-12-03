import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createBackup, restoreDatabases } from './backup.ts'
import { instanceDbPath } from './paths.ts'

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

test('restoreDatabases skips files that Finder leaves next to the instance directories', () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-backup-'))
  writeDb(instanceDbPath(home, 'dev'), 'before')
  const backup = createBackup(home, { now: 0, previous: undefined, commit: 'a'.repeat(40) })
  writeFileSync(join(backup, 'instances', '.DS_Store'), '')
  writeDb(instanceDbPath(home, 'dev'), 'after')

  restoreDatabases(home, backup)

  expect(readDb(instanceDbPath(home, 'dev'))).toBe('before')
})
