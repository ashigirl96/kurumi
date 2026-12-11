import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { kurumiDbPath } from '../home.ts'
import { openKurumiDb } from './kurumi-db.ts'

test('空の Kurumi Home に作る kurumi.db の版と create 文は、スナップショットの記録と変わらない', () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-db-'))
  try {
    openKurumiDb(home).close()
    const db = new Database(kurumiDbPath(home))
    try {
      const { user_version: version } = db
        .query<{ user_version: number }, []>('pragma user_version')
        .get()!
      const statements = db
        .query<{ sql: string }, []>(
          'select sql from sqlite_master where sql is not null order by tbl_name, type desc, name',
        )
        .all()
        .map((o) => `${o.sql};`)
      expect([`pragma user_version = ${version};`, ...statements].join('\n\n')).toMatchSnapshot()
    } finally {
      db.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('版 8 の kurumi.db は、版 9 の手順で削除中の印の欄が足され、既にある Agent は削除中ではない', () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-db-'))
  try {
    openKurumiDb(home).close()
    const raw = new Database(kurumiDbPath(home))
    raw.run('alter table agents drop column deleting')
    raw.run('pragma user_version = 8')
    raw.close()
    const db = openKurumiDb(home)
    try {
      expect(db.deletingAgentIds()).toEqual([])
      expect(db.agents().map((a) => a.name)).toEqual(['default'])
      expect(db.isDeleting(db.defaultAgentId())).toBe(false)
    } finally {
      db.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
