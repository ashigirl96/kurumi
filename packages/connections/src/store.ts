import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { createKey, readKey } from './key.ts'
import {
  type Connection,
  type Credential,
  type Destination,
  type HostPortKey,
  keyOf,
  type PluginBinding,
} from './model.ts'
import { seal, unseal } from './seal.ts'

export class ConnectionError extends Error {}

const nameRule = /^[a-z0-9][a-z0-9-]{0,62}$/

type Row = { name: string; destinations: string; secret: Uint8Array; plugin: string | null }

const toConnection = (row: Row): Connection => {
  const destinations: Destination[] = JSON.parse(row.destinations)
  return row.plugin === null
    ? { name: row.name, destinations }
    : { name: row.name, destinations, plugin: JSON.parse(row.plugin) satisfies PluginBinding }
}

export const openConnections = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dbPath = join(dir, 'connections.db')
  const db = new Database(dbPath, { create: true, strict: true })
  chmodSync(dbPath, 0o600)
  db.run(
    'create table if not exists connections (name text primary key, destinations text not null, secret blob not null) strict',
  )
  // 列を足す前の保管は、既にある行を書き換えず、Plugin なしのまま読む
  if (
    !db
      .query<{ name: string }, []>('pragma table_info(connections)')
      .all()
      .some((c) => c.name === 'plugin')
  )
    db.run('alter table connections add column plugin text')
  const keyPath = join(dir, 'connections.key')
  const key = readKey(keyPath) ?? createKey(keyPath)
  const rows = () => db.query<Row, []>('select * from connections order by name').all()

  return {
    list: (): Connection[] => rows().map(toConnection),

    add: (
      name: string,
      destinations: readonly Destination[],
      secret: string,
      plugin?: PluginBinding,
    ) => {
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
        db.query(
          'insert into connections (name, destinations, secret, plugin) values (?, ?, ?, ?)',
        ).run(
          name,
          JSON.stringify(destinations),
          // aad に名前を入れ、封を別の行へ写しても開けないようにする
          seal(key, name, secret),
          plugin === undefined ? null : JSON.stringify(plugin),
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

    credentials: (names: readonly string[]): ReadonlyMap<HostPortKey, Credential> => {
      const byName = new Map(rows().map((r) => [r.name, r]))
      const out = new Map<HostPortKey, Credential>()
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
