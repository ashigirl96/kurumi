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
    // OAuth の Connection だけが持つ。`oauthClient` は `oauth_clients.name`。2 つの endpoint は、利用者が確かめた写し。
    oauthClient: text('oauth_client'),
    oauthScope: text('oauth_scope'),
    oauthAuthorizationEndpoint: text('oauth_authorization_endpoint'),
    oauthTokenEndpoint: text('oauth_token_endpoint'),
    // null は、期限が無いトークン。
    oauthExpiresAt: timestamp('oauth_expires_at'),
    // 更新の貸し出し。取った 1 つのプロセスだけが更新する。
    oauthLeaseId: text('oauth_lease_id'),
    oauthLeaseUntil: timestamp('oauth_lease_until'),
    createdAt: timestamp('created_at').notNull(),
    updatedAt: timestamp('updated_at').notNull(),
  },
  (t) => [oneOf('connections_state_check', t.state, connectionStates)],
)

export const oauthClients = sqliteTable('oauth_clients', {
  // 封の追加の認証データなので、付け替える命令は作らない。
  name: text().primaryKey(),
  clientId: text('client_id').notNull(),
  authorizationEndpoint: text('authorization_endpoint').notNull(),
  tokenEndpoint: text('token_endpoint').notNull(),
  isPublic: integer('is_public', { mode: 'boolean' }).notNull(),
  // 認可の要求に足す値。URLSearchParams の文字列で、Kurumi が決める値の名前は入らない。
  authorizeParams: text('authorize_params').notNull().default(''),
  // seal(`oauth-client:${name}`, { secret })。公開クライアントは null。
  secret: blob({ mode: 'buffer' }),
  createdAt: timestamp('created_at').notNull(),
  updatedAt: timestamp('updated_at').notNull(),
})

export const storeMeta = sqliteTable(
  'store_meta',
  {
    id: integer().primaryKey(),
    // seal('store:key-check', Kurumi Home の id)。Connection が 1 つも無くても、鍵が合うかを確かめられる。
    keyCheck: blob('key_check', { mode: 'buffer' }).notNull(),
  },
  (t) => [check('store_meta_single_row', sql`${t.id} = 1`)],
)

// Connection ではないので、Assignment にも Credential Gateway の Route にも載らない。Slack の app を作る CLI と Host だけが読む。
export const slackConfig = sqliteTable(
  'slack_config',
  {
    id: integer().primaryKey(),
    teamId: text('team_id').notNull(),
    // seal('slack-config', { accessToken, refreshToken? })。refreshToken が無ければ、切れたら作り直さずに入れ直してもらう。
    sealed: blob({ mode: 'buffer' }).notNull(),
    // 作り直しの応答で知った期限。値を受けただけのときは null。
    expiresAt: timestamp('expires_at'),
    // 作り直しの貸し出し。取った 1 つのプロセスだけが `tooling.tokens.rotate` を呼ぶ。
    leaseId: text('lease_id'),
    leaseUntil: timestamp('lease_until'),
    updatedAt: timestamp('updated_at').notNull(),
  },
  (t) => [check('slack_config_single_row', sql`${t.id} = 1`)],
)

// Kurumi が作った Slack の app。作った直後に書くので、消す・続きから作るときの手がかりになる。利用者が自分で結んだ app は載せない。
export const slackApps = sqliteTable('slack_apps', {
  appId: text('app_id').primaryKey(),
  // `settings` の `agents.name`。DB をまたぐので外部キーは無い。
  agent: text().notNull().unique(),
  // app がある workspace。別の workspace の設定トークンでは、app が見えず、作ることも消すこともしない。
  teamId: text('team_id').notNull(),
  // 結ぶ Connection の名前と id。作る前に決めるので、続きから流し直しても、利用者の Connection を上書きしない。消すのは、この id の Connection だけ。
  connectionName: text('connection_name').notNull().unique(),
  connectionId: text('connection_id').notNull().unique(),
  createdAt: timestamp('created_at').notNull(),
})
