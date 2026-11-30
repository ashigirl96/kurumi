import { sql } from 'drizzle-orm'
import {
  type AnySQLiteColumn,
  check,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import { Brand } from 'effect'

export type TurnId = number & Brand.Brand<'TurnId'>
export const TurnId = Brand.nominal<TurnId>()
export type InboundMessageId = number & Brand.Brand<'InboundMessageId'>
export const InboundMessageId = Brand.nominal<InboundMessageId>()

export const turnStates = [
  'queued',
  'running',
  'closing',
  'completed',
  'failed',
  'interrupted',
] as const
export const inboundOutcomes = ['answered', 'interrupted', 'failed'] as const
export const outboundKinds = ['final', 'progress', 'notice'] as const
export const outboundStates = ['pending', 'sending', 'delivered', 'failed'] as const
export const sessionStatuses = ['active', 'lost', 'ended'] as const
/** 行の無い組は未許可 */
export const accessLevels = ['user', 'everyone'] as const
export const conversationKinds = ['dm', 'channel'] as const

export type TurnState = (typeof turnStates)[number]
export const unfinishedTurnStates = [
  'queued',
  'running',
  'closing',
] as const satisfies readonly TurnState[]

// Drizzle の SQLite の表には STRICT が無いので、列の値は CHECK で縛る。
const oneOf = (name: string, column: AnySQLiteColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(','))})`)

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })

export const turns = sqliteTable(
  'turns',
  {
    id: integer().$type<TurnId>().primaryKey({ autoIncrement: true }),
    sessionId: text('session_id').notNull(),
    state: text({ enum: turnStates }).notNull(),
    startedAt: timestamp('started_at'),
    endedAt: timestamp('ended_at'),
    endReason: text('end_reason'),
    promptUuid: text('prompt_uuid'),
    lastAssistantUuid: text('last_assistant_uuid'),
  },
  (t) => [oneOf('turns_state_check', t.state, turnStates)],
)

export const inboundMessages = sqliteTable(
  'inbound_messages',
  {
    id: integer().$type<InboundMessageId>().primaryKey({ autoIncrement: true }),
    channel: text().notNull(),
    conversation: text().notNull(),
    agent: text().notNull(),
    platformMessageId: text('platform_message_id').notNull(),
    sender: text().notNull(),
    // 次の 4 つは利用許可を入れる前の行に無い。その頃の受信は利用者のものだけだった。
    senderName: text('sender_name'),
    fromUser: integer('from_user', { mode: 'boolean' }).notNull().default(true),
    conversationKind: text('conversation_kind', { enum: conversationKinds }),
    conversationName: text('conversation_name'),
    body: text().notNull(),
    receivedAt: timestamp('received_at').notNull(),
    turnId: integer('turn_id')
      .$type<TurnId>()
      .references(() => turns.id),
    answeredAt: timestamp('answered_at'),
    outcome: text({ enum: inboundOutcomes }),
  },
  (t) => [
    unique().on(t.channel, t.agent, t.platformMessageId),
    oneOf('inbound_messages_outcome_check', t.outcome, inboundOutcomes),
    oneOf('inbound_messages_conversation_kind_check', t.conversationKind, conversationKinds),
  ],
)

export const access = sqliteTable(
  'access',
  {
    channel: text().notNull(),
    conversation: text().notNull(),
    agent: text().notNull(),
    level: text({ enum: accessLevels }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.channel, t.conversation, t.agent] }),
    oneOf('access_level_check', t.level, accessLevels),
  ],
)

export const toolCalls = sqliteTable('tool_calls', {
  toolUseId: text('tool_use_id').primaryKey(),
  turnId: integer('turn_id')
    .$type<TurnId>()
    .notNull()
    .references(() => turns.id),
  toolName: text('tool_name').notNull(),
  inputSummary: text('input_summary').notNull(),
  startedAt: timestamp('started_at').notNull(),
})

export const outboundMessages = sqliteTable(
  'outbound_messages',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    sessionId: text('session_id').notNull(),
    turnId: integer('turn_id').$type<TurnId>(),
    kind: text({ enum: outboundKinds }).notNull(),
    body: text().notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    state: text({ enum: outboundStates }).notNull(),
  },
  (t) => [
    oneOf('outbound_messages_kind_check', t.kind, outboundKinds),
    oneOf('outbound_messages_state_check', t.state, outboundStates),
  ],
)

export const sessions = sqliteTable(
  'sessions',
  {
    id: text().primaryKey(),
    channel: text().notNull(),
    conversation: text().notNull(),
    agent: text().notNull(),
    claudeSessionId: text('claude_session_id'),
    status: text({ enum: sessionStatuses }).notNull(),
  },
  (t) => [
    oneOf('sessions_status_check', t.status, sessionStatuses),
    uniqueIndex('sessions_active_channel_conversation_agent')
      .on(t.channel, t.conversation, t.agent)
      .where(sql`${t.status} = 'active'`),
  ],
)
