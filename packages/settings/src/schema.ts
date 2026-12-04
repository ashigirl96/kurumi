import { sql } from 'drizzle-orm'
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core'

export const decisions = ['allow', 'ask', 'deny'] as const
export const egressPolicies = ['restricted', 'open'] as const
export const ruleSources = ['cli', 'approval'] as const

// Drizzle の SQLite の表には STRICT が無いので、列の値は CHECK で縛る。
const oneOf = (name: string, column: AnySQLiteColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(','))})`)

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })

export const defaultScheduleLimit = 3
export const defaultScheduleDays = 30

// 設定の列は NULL を許し、足りないことはホストの起動で見つける。
export const agents = sqliteTable('agents', {
  name: text().primaryKey(),
  model: text(),
  gitName: text('git_name'),
  gitEmail: text('git_email'),
  // CHECK を足すと表の作り直しになるので、値の集合は型でだけ縛る。
  egress: text({ enum: egressPolicies }).notNull().default('restricted'),
  // 利用者以外が登録できる、1 人あたりの有効な予定の数と期限（日）。
  scheduleLimit: integer('schedule_limit').notNull().default(defaultScheduleLimit),
  scheduleDays: integer('schedule_days').notNull().default(defaultScheduleDays),
})

// Agent の Channel が使う Slack の app の Connection。受信の宛先は届いた app で決まるので、1 つの app は 1 つの Agent にだけ属する。
export const channels = sqliteTable('channels', {
  agent: text()
    .primaryKey()
    .references(() => agents.name, { onDelete: 'cascade' }),
  // 保管の `connections.id`。DB をまたぐので外部キーは無い。
  connectionId: text('connection_id').notNull().unique(),
})

export const slackUser = sqliteTable(
  'slack_connection',
  {
    id: integer().primaryKey(),
    userId: text('user_id').notNull(),
  },
  (t) => [check('slack_connection_single_row', sql`${t.id} = 1`)],
)

export const defaultOccurrenceSlots = 2

export const homeSettings = sqliteTable(
  'home_settings',
  {
    id: integer().primaryKey(),
    occurrenceSlots: integer('occurrence_slots').notNull().default(defaultOccurrenceSlots),
  },
  (t) => [
    check('home_settings_single_row', sql`${t.id} = 1`),
    check('home_settings_slots_positive', sql`${t.occurrenceSlots} >= 1`),
  ],
)

export const assignments = sqliteTable(
  'assignments',
  {
    agent: text()
      .notNull()
      .references(() => agents.name, { onDelete: 'cascade' }),
    // 保管の `connections.id`。DB をまたぐので外部キーは無い。
    connectionId: text('connection_id').notNull(),
    defaultDecision: text('default_decision', { enum: decisions }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.agent, t.connectionId] }),
    oneOf('assignments_default_decision_check', t.defaultDecision, decisions),
  ],
)

const ofAssignment = (t: { agent: AnySQLiteColumn; connectionId: AnySQLiteColumn }) =>
  foreignKey({
    columns: [t.agent, t.connectionId],
    foreignColumns: [assignments.agent, assignments.connectionId],
  }).onDelete('cascade')

export const cliRoutes = sqliteTable(
  'cli_routes',
  {
    agent: text().notNull(),
    host: text().notNull(),
    port: integer().notNull(),
    connectionId: text('connection_id').notNull(),
  },
  // 主キーが「1 つの Agent の CLI の Route では、1 つの宛先に Connection は 1 つ」を守る。
  (t) => [primaryKey({ columns: [t.agent, t.host, t.port] }), ofAssignment(t)],
)

export const rules = sqliteTable(
  'rules',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    agent: text().notNull(),
    connectionId: text('connection_id').notNull(),
    // `host` か `host:port`。null は、その Connection のどの宛先にも当たる。
    host: text(),
    // 大文字。'*' は任意。
    method: text().notNull(),
    path: text().notNull(),
    // MCP の Route の Rule だけが持つ。null は任意（MCP でない要求には、値のある Rule は当たらない）。
    rpcMethod: text('rpc_method'),
    tool: text(),
    decision: text({ enum: decisions }).notNull(),
    source: text({ enum: ruleSources }).notNull(),
    createdAt: timestamp('created_at').notNull(),
  },
  (t) => [ofAssignment(t), oneOf('rules_decision_check', t.decision, decisions)],
)

// 利用者が足したホスト。port は見ない。
export const egressHosts = sqliteTable(
  'egress_hosts',
  {
    agent: text()
      .notNull()
      .references(() => agents.name, { onDelete: 'cascade' }),
    host: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.agent, t.host] })],
)
