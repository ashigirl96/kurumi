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
  templates,
} from './model.ts'
import { seal, unseal } from './seal.ts'

export class ConnectionError extends Error {}

const nameRule = /^[a-z0-9][a-z0-9-]{0,62}$/

type Row = {
  name: string
  destinations: string
  secret: Uint8Array
  plugin: string | null
  enabled: number
  plugin_enabled: number
}

const toConnection = (row: Row): Connection => {
  const destinations: Destination[] = JSON.parse(row.destinations)
  const enabled = row.enabled === 1
  const binding: PluginBinding | null = row.plugin === null ? null : JSON.parse(row.plugin)
  return binding === null
    ? { name: row.name, destinations, enabled }
    : {
        name: row.name,
        destinations,
        enabled,
        plugin: { ...binding, enabled: row.plugin_enabled === 1 },
      }
}

export const openConnections = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dbPath = join(dir, 'connections.db')
  const db = new Database(dbPath, { create: true, strict: true })
  chmodSync(dbPath, 0o600)
  db.run('pragma foreign_keys = on')
  db.run(
    'create table if not exists connections (name text primary key, destinations text not null, secret blob not null, plugin text) strict',
  )
  // 行が無ければ無効。この表を持たない古い保管の Connection は、権限を広げずに無効のまま読める
  db.run(
    'create table if not exists enabled_connections (name text primary key references connections(name) on delete cascade) strict',
  )
  // 無効だけを行に持つので、この表が空の古い保管でも Plugin は有効のまま読める
  db.run(
    'create table if not exists disabled_plugins (name text primary key references connections(name) on delete cascade) strict',
  )
  const keyPath = join(dir, 'connections.key')
  const key = readKey(keyPath) ?? createKey(keyPath)
  const rows = () =>
    db
      .query<Row, []>(
        'select c.*, e.name is not null as enabled, d.name is null as plugin_enabled from connections c left join enabled_connections e on e.name = c.name left join disabled_plugins d on d.name = c.name order by c.name',
      )
      .all()

  return {
    list: (): Connection[] => rows().map(toConnection),

    add: (template: string, requestedName: string | undefined, secret: string): Connection => {
      const t = Object.hasOwn(templates, template) ? templates[template] : undefined
      if (!t) throw new ConnectionError(`unknown template: ${template}`)
      // 秘密は Credential Gateway がヘッダーに入れ、制御文字があると要求の処理の中で throw する
      if (!/^[\x21-\x7e]+$/.test(secret))
        throw new ConnectionError('the secret must be printable ASCII without spaces')
      if (!secret.startsWith(t.secretPrefix))
        throw new ConnectionError(`the secret for ${template} must start with ${t.secretPrefix}`)
      const name = requestedName ?? template
      const { destinations, plugin } = t
      if (!nameRule.test(name)) throw new ConnectionError(`invalid connection name: ${name}`)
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
        db.transaction(() => {
          db.query(
            'insert into connections (name, destinations, secret, plugin) values (?, ?, ?, ?)',
          ).run(
            name,
            JSON.stringify(destinations),
            // aad に名前を入れ、封を別の行へ写しても開けないようにする
            seal(key, name, secret),
            plugin === undefined ? null : JSON.stringify(plugin),
          )
          db.query('insert into enabled_connections (name) values (?)').run(name)
        })()
      } catch (e) {
        if (String(e).includes('UNIQUE'))
          throw new ConnectionError(`connection ${name} already exists`)
        throw e
      }
      return {
        name,
        destinations,
        enabled: true,
        ...(plugin ? { plugin: { ...plugin, enabled: true } } : {}),
      }
    },

    remove: (name: string) => {
      if (db.query('delete from connections where name = ?').run(name).changes === 0)
        throw new ConnectionError(`no connection named ${name}`)
    },

    setEnabled: (name: string, enabled: boolean) => {
      if (!rows().some((r) => r.name === name))
        throw new ConnectionError(`no connection named ${name}`)
      db.query(
        enabled
          ? 'insert or ignore into enabled_connections (name) values (?)'
          : 'delete from enabled_connections where name = ?',
      ).run(name)
    },

    setPluginEnabled: (name: string, enabled: boolean) => {
      const row = rows().find((r) => r.name === name)
      if (!row) throw new ConnectionError(`no connection named ${name}`)
      if (row.plugin === null) throw new ConnectionError(`connection ${name} has no Plugin`)
      db.query(
        enabled
          ? 'delete from disabled_plugins where name = ?'
          : 'insert or ignore into disabled_plugins (name) values (?)',
      ).run(name)
    },

    credentials: (): ReadonlyMap<HostPortKey, Credential> => {
      const out = new Map<HostPortKey, Credential>()
      for (const row of rows().filter((r) => r.enabled === 1)) {
        const secret = unseal(key, row.name, Buffer.from(row.secret))
        if (typeof secret !== 'string')
          throw new ConnectionError(`connection ${row.name} is malformed`)
        for (const d of toConnection(row).destinations)
          out.set(keyOf(d), { connection: row.name, attach: d.attach, secret })
      }
      return out
    },

    close: () => db.close(),
  }
}
