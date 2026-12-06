import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { createKey, readKey } from './key.ts'
import type { Connection, Credential, Destination } from './model.ts'
import { seal, unseal } from './seal.ts'

export class ConnectionError extends Error {}

const nameRule = /^[a-z0-9][a-z0-9-]{0,62}$/

const keyOf = (d: { host: string; port: number }) => `${d.host}:${d.port}`

type Row = { name: string; destinations: string; secret: Uint8Array }

const toConnection = (row: Row): Connection => {
  const destinations: Destination[] = JSON.parse(row.destinations)
  return { name: row.name, destinations }
}

/** `dir` に `connections.db`（封をした秘密）と `connections.key`（封の鍵、0600）を置く */
export const openConnections = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dbPath = join(dir, 'connections.db')
  const db = new Database(dbPath, { create: true, strict: true })
  chmodSync(dbPath, 0o600)
  db.run(
    'create table if not exists connections (name text primary key, destinations text not null, secret blob not null) strict',
  )
  const keyPath = join(dir, 'connections.key')
  const key = readKey(keyPath) ?? createKey(keyPath)
  const rows = () => db.query<Row, []>('select * from connections order by name').all()

  return {
    list: (): Connection[] => rows().map(toConnection),

    add: (name: string, destinations: readonly Destination[], secret: string) => {
      if (!nameRule.test(name)) throw new ConnectionError(`invalid connection name: ${name}`)
      if (secret === '') throw new ConnectionError('the secret is empty')
      // 1 つの宛先の秘密を 1 つに決めるため、ほかの Connection と宛先を共有させない
      const taken = new Map(
        rows().flatMap((r) => toConnection(r).destinations.map((d) => [keyOf(d), r.name])),
      )
      for (const d of destinations) {
        const owner = taken.get(keyOf(d))
        if (owner !== undefined)
          throw new ConnectionError(`${keyOf(d)} already belongs to connection ${owner}`)
      }
      try {
        db.query('insert into connections values (?, ?, ?)').run(
          name,
          JSON.stringify(destinations),
          seal(key, name, secret),
        )
      } catch (e) {
        if (String(e).includes('UNIQUE'))
          throw new ConnectionError(`connection ${name} already exists`)
        throw e
      }
    },

    remove: (name: string) => {
      if (db.query('delete from connections where name = ?').run(name).changes === 0)
        throw new ConnectionError(`no connection named ${name}`)
    },

    /** 名指した Connection の宛先ごとの秘密。1 つでも無ければ断る */
    credentials: (names: readonly string[]): ReadonlyMap<string, Credential> => {
      const byName = new Map(rows().map((r) => [r.name, r]))
      const out = new Map<string, Credential>()
      for (const name of new Set(names)) {
        const row = byName.get(name)
        if (row === undefined) throw new ConnectionError(`no connection named ${name}`)
        const secret = unseal(key, name, Buffer.from(row.secret))
        if (typeof secret !== 'string') throw new ConnectionError(`connection ${name} is malformed`)
        for (const d of toConnection(row).destinations)
          out.set(keyOf(d), { connection: name, attach: d.attach, secret })
      }
      return out
    },

    close: () => db.close(),
  }
}
