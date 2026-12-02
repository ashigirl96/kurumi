import { sql } from 'drizzle-orm'
import {
  type AnySQLiteColumn,
  blob,
  check,
  integer,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core'

import { type Destination, type Routes, type VerifyStep, connectionStates } from './model.ts'

// Drizzle の SQLite の表には STRICT が無いので、列の値は CHECK で縛る。
const oneOf = (name: string, column: AnySQLiteColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(','))})`)

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })

export const connections = sqliteTable(
  'connections',
  {
    // Instance の DB はこの値で指す。古い台帳の id をそのまま使えるように、UUID を強制しない。
    id: text().primaryKey(),
    // 封の追加の認証データなので、付け替える命令は作らない。
    name: text().notNull().unique(),
    // 一覧に出す札。判断には使わない。
    service: text().notNull(),
    account: text(),
    model: integer({ mode: 'boolean' }).notNull().default(false),
    state: text({ enum: connectionStates }).notNull().default('usable'),
    destinations: text({ mode: 'json' }).$type<readonly Destination[]>().notNull(),
    routes: text({ mode: 'json' }).$type<Routes>().notNull(),
    verify: text({ mode: 'json' }).$type<readonly VerifyStep[]>(),
    // seal(`connection:${name}`, Credential)。Credential の要らない Connection は null。
    credential: blob({ mode: 'buffer' }),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull(),
  },
  (t) => [oneOf('connections_state_check', t.state, connectionStates)],
)

export const storeMeta = sqliteTable(
  'store_meta',
  {
    id: integer().primaryKey(),
    // seal('store:key-check', Kurumi Home の id)。Connection が 1 つも無くても、鍵が合うかを確かめられる。
    keyCheck: blob('key_check', { mode: 'buffer' }).notNull(),
  },
  (t) => [check('store_meta_single_row', sql`${t.id} = 1`)],
)
