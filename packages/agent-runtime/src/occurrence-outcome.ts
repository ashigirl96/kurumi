import { and, eq, gt, isNotNull, isNull, or } from 'drizzle-orm'
import { Effect } from 'effect'

import { footnoteSeparator } from './outbound.ts'
import { absoluteTime, zoneOf } from './schedule-rule.ts'
import {
  type ScheduleRow,
  effectiveDelivery,
  ensureActiveSession,
  parentAccessOf,
} from './schedule-store.ts'
import {
  type ConversationId,
  conversations,
  inboundMessages,
  occurrences,
  outboundMessages,
} from './schema.ts'
import { type Transaction, isAllowed, resetsOf, toConversation, upsertThread } from './store.ts'

type Outcome = (typeof occurrences.$inferInsert)['outcome']

const previousIsRunning = (tx: Transaction, scheduleId: number) =>
  tx
    .select({ id: occurrences.id })
    .from(occurrences)
    .leftJoin(inboundMessages, eq(inboundMessages.occurrenceId, occurrences.id))
    .where(
      and(
        eq(occurrences.scheduleId, scheduleId),
        or(
          eq(occurrences.outcome, 'checking'),
          and(
            eq(occurrences.outcome, 'woke'),
            isNotNull(inboundMessages.id),
            isNull(inboundMessages.outcome),
          ),
        ),
      ),
    )
    .limit(1)
    .pipe(Effect.map((rows) => rows.length > 0))

/** 最新の回まで見送ったときだけ知らせる。後ろに回が残るなら、その回の結果に任せる */
export const noticeLate = (
  tx: Transaction,
  schedule: ScheduleRow,
  occurrence: typeof occurrences.$inferSelect,
  nextAt: Date | null,
  now: number,
) =>
  Effect.gen(function* () {
    // 見回りがまだ取り戻していない回は、見回りが記録するときに決める
    if (nextAt !== null && nextAt.getTime() <= now) return
    const [later] = yield* tx
      .select({ id: occurrences.id })
      .from(occurrences)
      .where(
        and(
          eq(occurrences.scheduleId, schedule.id),
          gt(occurrences.scheduledAt, occurrence.scheduledAt),
        ),
      )
      .limit(1)
    if (later) return
    // 利用許可の無い会話には、時刻どおりの回（access）と同じく何も出さない
    if (!isAllowed(yield* parentAccessOf(tx, schedule.conversationId), schedule.registrantIsUser))
      return
    const upcoming =
      nextAt !== null && (schedule.expiresAt === null || nextAt < schedule.expiresAt)
        ? nextAt
        : null
    const zone = zoneOf(schedule.rule)
    const session = yield* ensureActiveSession(tx, schedule.conversationId)
    yield* tx
      .insert(outboundMessages)
      .values({
        sessionId: session.id,
        turnId: null,
        kind: 'notice',
        body: [
          `*「${schedule.summary}」の予定を見送りました*`,
          `${absoluteTime(occurrence.scheduledAt.getTime(), zone, now)} の回は、予定の時刻から大きく遅れたため起こしませんでした。Mac のスリープなどで Kurumi が止まっていると、こうなります。`,
          upcoming === null
            ? 'この予定に、次の回はありません。'
            : `次の回は ${absoluteTime(upcoming.getTime(), zone, now)} です。`,
          `${footnoteSeparator}kurumi schedule show ${schedule.id}`,
        ].join('\n'),
        idempotencyKey: `late:${occurrence.id}`,
        state: 'pending',
      })
      .onConflictDoNothing()
  })

export const deliverWake = (
  tx: Transaction,
  schedule: ScheduleRow,
  occurrenceId: number,
  now: number,
) =>
  Effect.gen(function* () {
    const [destinationRow] = yield* tx
      .select()
      .from(conversations)
      .where(eq(conversations.id, schedule.conversationId))
    const destination = destinationRow && toConversation(destinationRow)
    let conversationId = schedule.conversationId
    if (effectiveDelivery(schedule, destination!) === 'new-post') {
      const [parentRow] = yield* tx
        .select()
        .from(conversations)
        .where(eq(conversations.id, destination!.parentId ?? destination!.id))
      const parent = parentRow && toConversation(parentRow)
      const thread = yield* upsertThread(tx, parent!, { kind: 'unrooted', occurrenceId }, 'agent')
      conversationId = thread.id
    }
    return yield* wakeOccurrence(tx, schedule, occurrenceId, conversationId, now)
  })

const wakeOccurrence = (
  tx: Transaction,
  schedule: ScheduleRow,
  occurrenceId: number,
  conversationId: ConversationId,
  receivedAt: number,
) =>
  Effect.gen(function* () {
    const session = yield* ensureActiveSession(tx, conversationId)
    yield* tx.insert(inboundMessages).values({
      conversationId,
      platformMessageId: `occurrence:${occurrenceId}`,
      sender: schedule.registrant,
      senderName: schedule.registrantName,
      fromUser: schedule.registrantIsUser,
      mentioned: true,
      wakes: true,
      body: schedule.request,
      receivedAt: new Date(receivedAt),
      occurrenceId,
      afterReset: resetsOf(conversationId),
    })
    return session
  })

/** checking の回の結果を決めるときは、その回自身を重なりに数えないよう overlapRule を外す */
export const decide = (
  tx: Transaction,
  schedule: ScheduleRow,
  last: number,
  now: number,
  overlapRule = true,
) =>
  Effect.gen(function* () {
    if (now - last > schedule.lateLimitMs) return 'late' satisfies Outcome
    if (overlapRule && (yield* previousIsRunning(tx, schedule.id)))
      return 'overlap' satisfies Outcome
    const access = yield* parentAccessOf(tx, schedule.conversationId)
    if (!isAllowed(access, schedule.registrantIsUser)) return 'access' satisfies Outcome
    return 'woke' satisfies Outcome
  })
