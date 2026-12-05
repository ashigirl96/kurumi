import { sql } from 'drizzle-orm'
import {
  type AnySQLiteColumn,
  check,
  customType,
  index,
  integer,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import { Brand } from 'effect'
import { z } from 'zod'

import { AttachmentRef, OutboundAttachment, parseAttachments } from './attachments.ts'
import type { CheckState } from './check-verdict.ts'
import type { ScheduleRule } from './schedule-rule.ts'

export type TurnId = number & Brand.Brand<'TurnId'>
export const TurnId = Brand.nominal<TurnId>()
export type InboundMessageId = number & Brand.Brand<'InboundMessageId'>
export const InboundMessageId = Brand.nominal<InboundMessageId>()
export type ConversationId = number & Brand.Brand<'ConversationId'>
export const ConversationId = Brand.nominal<ConversationId>()
export type Summary = string & Brand.Brand<'Summary'>
export const Summary = Brand.nominal<Summary>()

export const turnStates = [
  'queued',
  'running',
  'closing',
  'completed',
  'failed',
  'interrupted',
] as const
export const inboundOutcomes = ['answered', 'skipped', 'interrupted', 'failed'] as const
export const outboundKinds = [
  'final',
  'progress',
  'notice',
  'schedule',
  'schedule-refresh',
] as const
export const outboundStates = ['pending', 'sending', 'delivered', 'failed'] as const
export const scheduleDeliveries = ['here', 'new-post'] as const
export const scheduleStates = ['active', 'paused', 'ended'] as const
export const scheduleEndReasons = ['done', 'removed', 'expired'] as const
export const occurrenceOutcomes = [
  'woke',
  'late',
  'overlap',
  'access',
  'checking',
  'quiet',
  'check-failed',
  'stopped',
] as const
export const checkResults = ['wake', 'quiet', 'failed'] as const
export const sessionStatuses = ['active', 'ended'] as const
/** 親の会話の `access` 列が null なら未許可 */
export const accessLevels = ['user', 'everyone'] as const
export const accessAnswers = [...accessLevels, 'denied'] as const
export const conversationKinds = ['dm', 'channel'] as const
export const conversationStyles = ['timeline', 'threads'] as const
export const threadOrigins = ['user', 'agent', 'mention'] as const
/** 整理のターンの契機。通常のターンは null。作るのは 'memory' だけで、ほかの値は既にある行を読むために残す */
export const maintenanceReasons = ['idle', 'reset', 'compaction', 'memory'] as const
export type MaintenanceReason = (typeof maintenanceReasons)[number]

export type TurnState = (typeof turnStates)[number]
export type ConversationStyle = (typeof conversationStyles)[number]
export const unfinishedTurnStates = [
  'queued',
  'running',
  'closing',
] as const satisfies readonly TurnState[]

// Drizzle の SQLite の表には STRICT が無いので、列の値は CHECK で縛る。
const oneOf = (name: string, column: AnySQLiteColumn, values: readonly string[]) =>
  check(name, sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(','))})`)

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })

const attachmentsColumn = <T extends AttachmentRef | OutboundAttachment>(schema: z.ZodType<T>) =>
  customType<{ data: readonly T[]; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value) => JSON.stringify(value),
    fromDriver: (value) => parseAttachments(schema, value) ?? [],
  })

/** スレッドが、親の会話の History のうち、分岐の時点までを最初のターンの入力に引き継ぐための手がかり */
export type BranchPoint = {
  readonly parentId: ConversationId
  /** 引き継ぐ親の会話の Reset の世代。親を後で Reset しても、分岐したときの文脈を保つ */
  readonly parentResets: number
  /** 分岐の時点（ms）。この時刻より後の親の発言は引き継がない */
  readonly until: number
}

export type BranchSpec = BranchPoint & {
  /** エージェントが決めた分岐だけ。利用者の受信ではなく、子の最初のターンの入力になる */
  readonly handoff?: string
}

export type ClosingDecision = {
  /** CLI が取り消した押し込みの受信。ターンの終わり方によらず interrupted にする */
  readonly cancelledInbound?: readonly InboundMessageId[]
  /** 見送ったやり取りの受信。そのやり取りは終わっているので、ターンの終わり方によらず skipped にする */
  readonly skippedInbound?: readonly InboundMessageId[]
  /** モデルが読む前に閉じる押し込みの受信。残しただけの発言は、割り当てを外して次に起こす受信と同じ束へ戻す */
  readonly releasedInbound?: readonly InboundMessageId[]
  /** 正常に終わるときだけ、そのターンを起こした発言の下に、この終わりから分岐するスレッドと Session を同じトランザクションで作る */
  readonly branch?: { readonly rootPlatformMessageId: string; readonly handoff: string }
}

/** Connection は名前で持ち、流すたびに Assignment で引き直す */
export type WakeCheck = {
  readonly connection: string
  readonly script: string
}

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
    // 整理のターンは受信を持たず、チャットに何も出さない。CHECK を足すと表の作り直しになるので、値の集合は型でだけ縛る。
    maintenance: text({ enum: maintenanceReasons }),
    indicatorAnchor: text('indicator_anchor'),
    closingDecision: text('closing_decision', { mode: 'json' }).$type<ClosingDecision>(),
  },
  (t) => [oneOf('turns_state_check', t.state, turnStates)],
)

export const conversations = sqliteTable(
  'conversations',
  {
    id: integer().$type<ConversationId>().primaryKey({ autoIncrement: true }),
    channel: text().notNull(),
    agent: text().notNull(),
    room: text().notNull(),
    // 親の会話は ''。NULL だと一意制約が効かない。
    threadRoot: text('thread_root').notNull(),
    parentId: integer('parent_id')
      .$type<ConversationId>()
      .references((): AnySQLiteColumn => conversations.id),
    kind: text({ enum: conversationKinds }).notNull(),
    name: text(),
    style: text({ enum: conversationStyles }),
    access: text({ enum: accessLevels }),
    joined: integer({ mode: 'boolean' }).notNull().default(false),
    createdBy: text('created_by', { enum: threadOrigins }),
    // やり直した回数。History と Session は、どのやり直しの後かをこの値で持つ。
    resets: integer().notNull().default(0),
  },
  (t) => [
    unique().on(t.channel, t.agent, t.room, t.threadRoot),
    oneOf('conversations_kind_check', t.kind, conversationKinds),
    oneOf('conversations_style_check', t.style, conversationStyles),
    oneOf('conversations_access_check', t.access, accessLevels),
    oneOf('conversations_created_by_check', t.createdBy, threadOrigins),
    // 型と利用許可は親の会話にだけ、作った者と親への参照はスレッドにだけ入る。
    check(
      'conversations_shape_check',
      sql`(${t.threadRoot} = '' and ${t.parentId} is null and ${t.style} is not null and ${t.createdBy} is null) or (${t.threadRoot} <> '' and ${t.parentId} is not null and ${t.style} is null and ${t.access} is null and ${t.createdBy} is not null)`,
    ),
    check(
      'conversations_dm_check',
      sql`${t.kind} <> 'dm' or ${t.threadRoot} <> '' or ${t.access} = 'user'`,
    ),
  ],
)

export const inboundMessages = sqliteTable(
  'inbound_messages',
  {
    id: integer().$type<InboundMessageId>().primaryKey({ autoIncrement: true }),
    conversationId: integer('conversation_id')
      .$type<ConversationId>()
      .notNull()
      .references(() => conversations.id),
    platformMessageId: text('platform_message_id').notNull(),
    sender: text().notNull(),
    senderName: text('sender_name'),
    fromUser: integer('from_user', { mode: 'boolean' }).notNull().default(true),
    mentioned: integer({ mode: 'boolean' }).notNull(),
    afterReset: integer('after_reset').notNull().default(0),
    // false は、会話履歴に残すだけの発言で、次に起こす受信と同じ束で渡る。
    wakes: integer({ mode: 'boolean' }).notNull().default(true),
    body: text().notNull(),
    receivedAt: timestamp('received_at').notNull(),
    // 付いたファイルの参照だけを持つ。null は付いていない。
    attachments: attachmentsColumn(AttachmentRef)('attachments'),
    turnId: integer('turn_id')
      .$type<TurnId>()
      .references(() => turns.id),
    answeredAt: timestamp('answered_at'),
    outcome: text({ enum: inboundOutcomes }),
    // 予定の回が起こした行だけに入り、null は生の受信。
    occurrenceId: integer('occurrence_id').references((): AnySQLiteColumn => occurrences.id),
  },
  (t) => [
    unique().on(t.conversationId, t.platformMessageId),
    uniqueIndex('inbound_messages_occurrence').on(t.occurrenceId),
    oneOf('inbound_messages_outcome_check', t.outcome, inboundOutcomes),
  ],
)

export const schedules = sqliteTable(
  'schedules',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    agent: text().notNull(),
    // Session の id は Reset で古くなるので、届け先は会話で持つ。
    conversationId: integer('conversation_id')
      .$type<ConversationId>()
      .notNull()
      .references(() => conversations.id),
    // CLI で登録したときは null。
    registeredIn: integer('registered_in')
      .$type<ConversationId>()
      .references(() => conversations.id),
    delivery: text({ enum: scheduleDeliveries }).notNull().default('here'),
    request: text().notNull(),
    summary: text().$type<Summary>().notNull(),
    rule: text({ mode: 'json' }).$type<ScheduleRule>().notNull(),
    registrant: text().notNull(),
    registrantName: text('registrant_name'),
    registrantIsUser: integer('registrant_is_user', { mode: 'boolean' }).notNull(),
    state: text({ enum: scheduleStates }).notNull().default('active'),
    endReason: text('end_reason', { enum: scheduleEndReasons }),
    nextAt: timestamp('next_at'),
    lateLimitMs: integer('late_limit_ms').notNull(),
    createdAt: timestamp('created_at').notNull(),
    revision: integer().notNull().default(0),
    // 利用者以外が登録した予定だけに持つ。
    expiresAt: timestamp('expires_at'),
    check: text({ mode: 'json' }).$type<WakeCheck>(),
    checkState: text('check_state', { mode: 'json' }).$type<CheckState>(),
  },
  (t) => [
    oneOf('schedules_delivery_check', t.delivery, scheduleDeliveries),
    oneOf('schedules_state_check', t.state, scheduleStates),
    oneOf('schedules_end_reason_check', t.endReason, scheduleEndReasons),
    index('schedules_due').on(t.state, t.nextAt),
    index('schedules_registrant').on(t.agent, t.registrant, t.state),
  ],
)

export const scheduleNoticeKinds = ['registered', 'expired'] as const

// event_at を一意の鍵に入れ、同じ出来事の知らせを二重に書かない。
export const scheduleNotices = sqliteTable(
  'schedule_notices',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    scheduleId: integer('schedule_id')
      .notNull()
      .references(() => schedules.id),
    kind: text({ enum: scheduleNoticeKinds }).notNull(),
    eventAt: timestamp('event_at').notNull(),
    dmRoom: text('dm_room'),
    dmTs: text('dm_ts'),
    stoppedAt: timestamp('stopped_at'),
  },
  (t) => [
    unique().on(t.scheduleId, t.kind, t.eventAt),
    oneOf('schedule_notices_kind_check', t.kind, scheduleNoticeKinds),
  ],
)

export const occurrences = sqliteTable(
  'occurrences',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    scheduleId: integer('schedule_id')
      .notNull()
      .references(() => schedules.id),
    scheduledAt: timestamp('scheduled_at').notNull(),
    recordedAt: timestamp('recorded_at').notNull(),
    outcome: text({ enum: occurrenceOutcomes }).notNull(),
    // 確認が成功した回を outcome から引けない（late と access は確認を流さない回にも付く）ので、結果は outcome と分けて持つ。
    checkStartedAt: timestamp('check_started_at'),
    checkResult: text('check_result', { enum: checkResults }),
    checkNote: text('check_note'),
    checkFailure: text('check_failure'),
  },
  (t) => [
    unique().on(t.scheduleId, t.scheduledAt),
    oneOf('occurrences_outcome_check', t.outcome, occurrenceOutcomes),
    oneOf('occurrences_check_result_check', t.checkResult, checkResults),
  ],
)

export type HeldMention = {
  readonly threadRoot?: string
  readonly platformMessageId: string
  readonly sender: string
  readonly senderName: string
  readonly fromUser: boolean
  readonly conversationKind: (typeof conversationKinds)[number]
  readonly conversationName: string
  readonly body: string
  readonly attachments?: readonly AttachmentRef[]
  readonly receivedAtMs: number
}

/** bot がチャンネルに加わったときの依頼の出どころ。加えた人は Slack が付けないことがある */
export type JoinedBy = { readonly inviter?: string }

export const accessRequests = sqliteTable(
  'access_requests',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    channel: text().notNull(),
    agent: text().notNull(),
    room: text().notNull(),
    // 加わったときの依頼は、待つ間の最初のメンションが来るまで空のまま
    mention: text({ mode: 'json' }).$type<HeldMention>(),
    joined: text({ mode: 'json' }).$type<JoinedBy>(),
    answer: text({ enum: accessAnswers }),
    answeredBy: text('answered_by'),
    answeredAt: timestamp('answered_at'),
    dmTs: text('dm_ts'),
    createdAt: timestamp('created_at').notNull(),
  },
  (t) => [
    oneOf('access_requests_answer_check', t.answer, accessAnswers),
    uniqueIndex('access_requests_waiting')
      .on(t.channel, t.agent, t.room)
      .where(sql`${t.answer} is null`),
  ],
)

export const consolidationOutcomes = ['merged', 'conflicted', 'failed'] as const

/** Agent ごとの Memory の統合の記録。'conflicted' は、重なったファイルが次の夜にやり直しになったことを表す */
export const memoryConsolidations = sqliteTable(
  'memory_consolidations',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    agent: text().notNull(),
    // 統合の前の Memory の控えの名前（Agent の置き場所の下のディレクトリ名）
    backup: text().notNull(),
    outcome: text({ enum: consolidationOutcomes }).notNull(),
    // 統合が重なったファイルの、Memory の中での相対パス（JSON の配列）
    conflicts: text().notNull(),
    // 統合に渡した最後の受信と送信の id。次の統合は、最後に合わせ終えた統合のこの位置の続きから読む。
    lastInboundId: integer('last_inbound_id').notNull().default(0),
    lastOutboundId: integer('last_outbound_id').notNull().default(0),
    startedAt: timestamp('started_at').notNull(),
    endedAt: timestamp('ended_at').notNull(),
  },
  (t) => [oneOf('memory_consolidations_outcome_check', t.outcome, consolidationOutcomes)],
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

export const requestRoutes = ['cli', 'connector', 'mcp', 'egress'] as const
export const requestOutcomes = ['sent', 'refused', 'unknown'] as const
export const approvalAnswers = ['approved', 'denied', 'unanswered'] as const

/** Credential Gateway が判断した要求の記録。本文は大きさと SHA-256 だけ、クエリは名前だけを持つ */
export const gatewayRequests = sqliteTable(
  'gateway_requests',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    // 登録の前の試しの要求は、登録しているターンの turn_id に付く。
    turnId: integer('turn_id')
      .$type<TurnId>()
      .references(() => turns.id),
    occurrenceId: integer('occurrence_id').references((): AnySQLiteColumn => occurrences.id),
    agent: text().notNull(),
    route: text({ enum: requestRoutes }).notNull(),
    // 'egress' は Connection を使わないので null。
    connectionId: text('connection_id'),
    // Connection を消した後も読めるように、名前の写しを残す。
    connectionName: text('connection_name'),
    // 宛先が決まる前に断った Connector・MCP の要求は、host と port が null。
    host: text(),
    port: integer(),
    // 復号しない通信（tunnel）は、method と path が null。
    method: text(),
    path: text(),
    queryNames: text('query_names', { mode: 'json' }).$type<readonly string[]>(),
    // 'allow' | 'ask' | 'deny'。'egress' と、判断の前に断った要求は null。
    decision: text(),
    // 決め手。Rule なら '12: allow GET /repos/*'、Default Decision なら 'default'。
    rule: text(),
    // null は、結果を書く前に Host が落ちた行。
    outcome: text({ enum: requestOutcomes }),
    // 断った理由の種類（`RefusalKind`）。
    refusal: text(),
    // 上流の status。
    status: integer(),
    bodyBytes: integer('body_bytes'),
    bodySha256: text('body_sha256'),
    // MCP の Route の、JSON-RPC の method と道具の名前（どちらも Host が検査した値）。toolChanged は、確かめた後に定義が変わっていたとき true。
    rpcMethod: text('rpc_method'),
    tool: text(),
    toolChanged: integer('tool_changed', { mode: 'boolean' }),
    // Connector の Route の、確かめていない札。判断には使わない。
    labelConnector: text('label_connector'),
    labelAction: text('label_action'),
    // 承認を尋ねたときだけ。尋ねなければ null。
    approval: text({ enum: approvalAnswers }),
    answeredBy: text('answered_by'),
    answeredAt: timestamp('answered_at'),
    // 承認した要求だけ、送る直前に書く。結果が null でこれがあれば、送ったかもしれない。
    sendStartedAt: timestamp('send_started_at'),
    startedAt: timestamp('started_at').notNull(),
    endedAt: timestamp('ended_at'),
  },
  (t) => [
    oneOf('gateway_requests_route_check', t.route, requestRoutes),
    oneOf('gateway_requests_outcome_check', t.outcome, requestOutcomes),
    oneOf('gateway_requests_approval_check', t.approval, approvalAnswers),
    check(
      'gateway_requests_owner_check',
      sql`(${t.turnId} is not null and ${t.occurrenceId} is null) or (${t.turnId} is null and ${t.occurrenceId} is not null)`,
    ),
  ],
)

export const outboundMessages = sqliteTable(
  'outbound_messages',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    sessionId: text('session_id').notNull(),
    turnId: integer('turn_id').$type<TurnId>(),
    kind: text({ enum: outboundKinds }).notNull(),
    body: text().notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    // 付けて送るファイル。Host が持つ写しを、届くか諦めるまで参照する。null は付けない。
    attachments: attachmentsColumn(OutboundAttachment)('attachments'),
    scheduleId: integer('schedule_id').references(() => schedules.id),
    // 送り終えた添付ファイルの数。送り直しは続きから出す。
    deliveredFiles: integer('delivered_files').notNull().default(0),
    state: text({ enum: outboundStates }).notNull(),
    createdAt: timestamp('created_at')
      .notNull()
      .default(sql`(cast(unixepoch('subsec') * 1000 as integer))`),
  },
  (t) => [
    oneOf('outbound_messages_kind_check', t.kind, outboundKinds),
    oneOf('outbound_messages_state_check', t.state, outboundStates),
  ],
)

// turn_id の無い行（CLI の登録）は、unique の対象から外れる。
export const scheduleCards = sqliteTable(
  'schedule_cards',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    scheduleId: integer('schedule_id')
      .notNull()
      .references(() => schedules.id),
    turnId: integer('turn_id')
      .$type<TurnId>()
      .references(() => turns.id),
    outboundId: integer('outbound_id').references(() => outboundMessages.id),
    // 返事の文が書かれた時点の、予定の revision
    revision: integer().notNull().default(0),
  },
  (t) => [
    unique().on(t.turnId, t.scheduleId),
    index('schedule_cards_schedule').on(t.scheduleId),
    index('schedule_cards_outbound').on(t.outboundId),
  ],
)

// 送った発言の ts は、長い文が分かれた部分ごとに 1 行ずつ残す。利用者はどの部分にもスレッドで返信できる。
export const outboundPosts = sqliteTable(
  'outbound_posts',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    outboundId: integer('outbound_id')
      .notNull()
      .references(() => outboundMessages.id),
    conversationId: integer('conversation_id')
      .$type<ConversationId>()
      .notNull()
      .references(() => conversations.id),
    platformMessageId: text('platform_message_id').notNull(),
  },
  (t) => [unique().on(t.conversationId, t.platformMessageId)],
)

export const sessions = sqliteTable(
  'sessions',
  {
    id: text().primaryKey(),
    conversationId: integer('conversation_id')
      .$type<ConversationId>()
      .notNull()
      .references(() => conversations.id),
    claudeSessionId: text('claude_session_id'),
    afterReset: integer('after_reset').notNull().default(0),
    branch: text('fork', { mode: 'json' }).$type<BranchSpec>(),
    status: text({ enum: sessionStatuses }).notNull(),
  },
  (t) => [
    oneOf('sessions_status_check', t.status, sessionStatuses),
    uniqueIndex('sessions_active_conversation')
      .on(t.conversationId)
      .where(sql`${t.status} = 'active'`),
  ],
)

export const controlKinds = ['stop', 'reset'] as const

/** Host の外（管理の CLI）が書き、Host が読んで実行する。`conversationId` が null なら Agent のすべての会話が対象 */
export const controlRequests = sqliteTable(
  'control_requests',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    kind: text({ enum: controlKinds }).notNull(),
    agent: text().notNull(),
    conversationId: integer('conversation_id')
      .$type<ConversationId>()
      .references(() => conversations.id),
    // やり直しで終える Session。2 度処理しても、終わった Session には何も起きない。
    sessionId: text('session_id'),
    requestedAt: timestamp('requested_at').notNull(),
    handledAt: timestamp('handled_at'),
  },
  (t) => [
    oneOf('control_requests_kind_check', t.kind, controlKinds),
    check(
      'control_requests_shape_check',
      sql`${t.kind} = 'stop' or (${t.conversationId} is not null and ${t.sessionId} is not null)`,
    ),
  ],
)
