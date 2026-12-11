import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { createKey, readKey } from './key.ts'
import {
  type Connection,
  type Credential,
  type Destination,
  type Grant,
  type GrantSnapshot,
  type HostPortKey,
  keyOf,
  type PluginBinding,
  templates,
} from './model.ts'
import { seal, unseal } from './seal.ts'

class ConnectionError extends Error {}

const nameRule = /^[a-z0-9][a-z0-9-]{0,62}$/

type Row = {
  name: string
  destinations: string
  secret: Uint8Array
  plugin: string | null
}

type GrantRow = Row & { plugin_enabled: number }

const parse = (row: Row) => {
  const destinations: Destination[] = JSON.parse(row.destinations)
  const binding: PluginBinding | undefined =
    row.plugin === null ? undefined : JSON.parse(row.plugin)
  return { destinations, binding }
}

const toConnection = (row: Row): Connection => {
  const { destinations, binding } = parse(row)
  return binding === undefined
    ? { name: row.name, destinations }
    : { name: row.name, destinations, plugin: binding }
}

const toGrant = (row: GrantRow): Grant => {
  const { destinations, binding } = parse(row)
  return binding === undefined
    ? { connection: row.name, destinations }
    : {
        connection: row.name,
        destinations,
        plugin: { ...binding, enabled: row.plugin_enabled === 1 },
      }
}

const grantsTable =
  'create table if not exists grants (agent text not null, connection text not null references connections(name) on delete cascade, plugin_enabled integer not null default 1, primary key (agent, connection)) strict'

/** 版 1 は Grant の表を持つ形。古い有効・無効の表は、この版に上げるときに 1 度だけ Grant に写す */
const grantsVersion = 1

export const openConnections = (dir: string, defaultAgentId: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dbPath = join(dir, 'connections.db')
  const db = new Database(dbPath, { create: true, strict: true })
  chmodSync(dbPath, 0o600)
  db.run('pragma foreign_keys = on')
  db.run(
    'create table if not exists connections (name text primary key, destinations text not null, secret blob not null, plugin text) strict',
  )
  // 古い有効・無効の表は、有効だった Connection だけを Default Agent に Grant して消す。無効だったものは保管に残す
  const version = db.query<{ user_version: number }, []>('pragma user_version').get()!.user_version
  if (version < grantsVersion)
    db.transaction(() => {
      db.run(grantsTable)
      const old = (table: string) =>
        db.query("select 1 from sqlite_master where type = 'table' and name = ?").get(table)
      if (old('enabled_connections')) {
        const pluginsOff = old('disabled_plugins')
          ? 'not exists (select 1 from disabled_plugins d where d.name = e.name)'
          : '1'
        db.query(
          `insert or ignore into grants (agent, connection, plugin_enabled) select ?, e.name, ${pluginsOff} from enabled_connections e`,
        ).run(defaultAgentId)
      }
      db.run('drop table if exists enabled_connections')
      db.run('drop table if exists disabled_plugins')
      db.run(`pragma user_version = ${grantsVersion}`)
    })()
  const keyPath = join(dir, 'connections.key')
  const key = readKey(keyPath) ?? createKey(keyPath)
  const grantRows = (agent: string) =>
    db
      .query<GrantRow, [string]>(
        'select c.*, g.plugin_enabled from grants g join connections c on c.name = g.connection where g.agent = ? order by c.name',
      )
      .all(agent)

  const grantOf = (agent: string, connection: string) => {
    const row = grantRows(agent).find((r) => r.name === connection)
    if (!row) throw new ConnectionError(`agent has no Grant for connection ${connection}`)
    return row
  }

  return {
    list: (): Connection[] =>
      db.query<Row, []>('select * from connections order by name').all().map(toConnection),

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
      return { name, destinations, ...(plugin ? { plugin } : {}) }
    },

    /** Grant は外部キーで同じ文の中で消える */
    remove: (name: string) => {
      if (db.query('delete from connections where name = ?').run(name).changes === 0)
        throw new ConnectionError(`no connection named ${name}`)
    },

    grants: (agent: string): Grant[] => grantRows(agent).map(toGrant),

    /** 読みと書きを 1 つのトランザクションにして、1 つの Agent の Grant の中で宛先が重ならないようにする */
    grant: (agent: string, connection: string): Grant =>
      db.transaction(() => {
        const row = db
          .query<Row, [string]>('select * from connections where name = ?')
          .get(connection)
        if (!row) throw new ConnectionError(`no connection named ${connection}`)
        const mine = toConnection(row)
        const taken = new Map(
          grantRows(agent).flatMap((r) => parse(r).destinations.map((d) => [keyOf(d), r.name])),
        )
        for (const g of grantRows(agent))
          if (g.name === connection)
            throw new ConnectionError(`agent already has a Grant for connection ${connection}`)
        for (const d of mine.destinations) {
          const owner = taken.get(keyOf(d))
          if (owner !== undefined)
            throw new ConnectionError(`${keyOf(d)} is already granted through connection ${owner}`)
        }
        db.query('insert into grants (agent, connection) values (?, ?)').run(agent, connection)
        return toGrant({ ...row, plugin_enabled: 1 })
      })(),

    revoke: (agent: string, connection: string) => {
      if (
        db.query('delete from grants where agent = ? and connection = ?').run(agent, connection)
          .changes === 0
      )
        throw new ConnectionError(`agent has no Grant for connection ${connection}`)
    },

    setPluginEnabled: (agent: string, connection: string, enabled: boolean): Grant => {
      const row = grantOf(agent, connection)
      if (row.plugin === null) throw new ConnectionError(`connection ${connection} has no Plugin`)
      db.query('update grants set plugin_enabled = ? where agent = ? and connection = ?').run(
        enabled ? 1 : 0,
        agent,
        connection,
      )
      return toGrant({ ...row, plugin_enabled: enabled ? 1 : 0 })
    },

    /** 1 つの読みから、Credential の表と、Plugin を持つ Grant を作る */
    snapshot: (agent: string): GrantSnapshot => {
      const rows = grantRows(agent)
      const credentials = new Map<HostPortKey, Credential>()
      for (const row of rows) {
        const secret = unseal(key, row.name, Buffer.from(row.secret))
        if (typeof secret !== 'string')
          throw new ConnectionError(`connection ${row.name} is malformed`)
        for (const d of parse(row).destinations)
          credentials.set(keyOf(d), { connection: row.name, attach: d.attach, secret })
      }
      return { credentials, grants: rows.map(toGrant) }
    },

    close: () => db.close(),
  }
}
