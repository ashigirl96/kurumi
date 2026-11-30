import { sql } from 'drizzle-orm'
import { check, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const credentialPurposes = ['model', 'github', 'slack'] as const

export type CredentialPurpose = (typeof credentialPurposes)[number]

// 設定の列は NULL を許し、足りないことはホストの起動で見つける。
export const agents = sqliteTable('agents', {
  name: text().primaryKey(),
  model: text(),
  gitName: text('git_name'),
  gitEmail: text('git_email'),
})

export const agentCredentials = sqliteTable(
  'agent_credentials',
  {
    agent: text()
      .notNull()
      .references(() => agents.name, { onDelete: 'cascade' }),
    purpose: text({ enum: credentialPurposes }).notNull(),
    credentialId: text('credential_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.agent, t.purpose] }),
    check(
      'agent_credentials_purpose_check',
      sql`${t.purpose} in (${sql.raw(credentialPurposes.map((v) => `'${v}'`).join(','))})`,
    ),
    // 受信の宛先は届いた app で決まるので、1 つの app は 1 つの Agent にだけ属する。
    uniqueIndex('agent_credentials_slack_app')
      .on(t.credentialId)
      .where(sql`${t.purpose} = 'slack'`),
  ],
)

/** Instance の利用者の Slack の id。Slack の app は Agent ごとの割り当て（`slack`）に持つ */
export const slackUser = sqliteTable(
  'slack_connection',
  {
    id: integer().primaryKey(),
    userId: text('user_id').notNull(),
  },
  (t) => [check('slack_connection_single_row', sql`${t.id} = 1`)],
)
