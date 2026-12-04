import { and, asc, eq, inArray, max } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { Effect } from 'effect'

import { ruleWords } from './schedule-rule.ts'
import { type ScheduleRow, isThreadsMainStream } from './schedule-store.ts'
import {
  type ConversationId,
  conversations,
  outboundMessages,
  outboundPosts,
  scheduleCards,
  schedules,
  sessions,
} from './schema.ts'
import { AgentRuntimeDb, type ConversationRow, toConversation } from './store.ts'

type ScheduleStatus = 'active' | 'paused' | 'done' | 'removed' | 'expired'

export type ScheduleCard = {
  readonly scheduleId: number
  readonly summary: string
  readonly status: ScheduleStatus
  readonly when: string
  readonly unworded: string | undefined
  readonly checkConnection: string | undefined
  readonly delivery: ScheduleRow['delivery']
  /** この投稿で届け方を切り替えられる */
  readonly switchable: boolean
  readonly changedAfterReply: boolean
}

const statusOf = (schedule: ScheduleRow): ScheduleStatus => {
  if (schedule.state !== 'ended') return schedule.state
  return schedule.endReason === 'removed' || schedule.endReason === 'expired'
    ? schedule.endReason
    : 'done'
}

// 届け方は予定の会話のものなので、ほかの会話（DM など）に出たカードでは切り替えない
const switchableIn = (destination: ConversationRow, carrier: ConversationId) =>
  carrier === destination.id && destination.kind !== 'dm' && !isThreadsMainStream(destination)

type Placed = {
  readonly schedule: ScheduleRow
  readonly destination: ConversationRow
  readonly carrier: ConversationId
  readonly kind: string
  readonly revision: number
}

const cardOf = ({ schedule, destination, carrier, kind, revision }: Placed, now: number) => {
  const { when, unworded } = ruleWords(schedule.rule, now, schedule.createdAt.getTime())
  const status = statusOf(schedule)
  return {
    scheduleId: schedule.id,
    summary: schedule.summary,
    status,
    when,
    unworded,
    checkConnection: schedule.check?.connection,
    delivery: schedule.delivery,
    switchable: switchableIn(destination, carrier),
    changedAfterReply:
      kind === 'final' &&
      schedule.revision > revision &&
      (status === 'active' || status === 'paused'),
  } satisfies ScheduleCard
}

const carrierConversations = alias(conversations, 'carrier')

export const cardsOfOutbound = (outboundId: number, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db
      .select({
        schedule: schedules,
        destination: conversations,
        carrier: sessions.conversationId,
        kind: outboundMessages.kind,
        revision: scheduleCards.revision,
      })
      .from(scheduleCards)
      .innerJoin(schedules, eq(schedules.id, scheduleCards.scheduleId))
      .innerJoin(conversations, eq(conversations.id, schedules.conversationId))
      .innerJoin(outboundMessages, eq(outboundMessages.id, scheduleCards.outboundId))
      .innerJoin(sessions, eq(sessions.id, outboundMessages.sessionId))
      .where(eq(scheduleCards.outboundId, outboundId))
      .orderBy(asc(scheduleCards.id))
    return rows.map((row) => cardOf({ ...row, destination: toConversation(row.destination) }, now))
  })

export type Rewrite = {
  readonly kind: 'final' | 'schedule'
  readonly room: string
  readonly body: string
  readonly posts: readonly string[]
  readonly cards: readonly ScheduleCard[]
}

export const rewritesOf = (scheduleId: number, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const carriers = yield* db
      .selectDistinct({
        id: outboundMessages.id,
        kind: outboundMessages.kind,
        body: outboundMessages.body,
      })
      .from(scheduleCards)
      .innerJoin(outboundMessages, eq(outboundMessages.id, scheduleCards.outboundId))
      .where(
        and(
          eq(scheduleCards.scheduleId, scheduleId),
          // 添付の送り出しで諦めた返事も、出し終えた部分の投稿は残るので、書き直す。
          inArray(outboundMessages.state, ['delivered', 'failed']),
          inArray(outboundMessages.kind, ['final', 'schedule']),
        ),
      )
      .orderBy(asc(outboundMessages.id))
    const rewrites: Rewrite[] = []
    for (const carrier of carriers) {
      if (carrier.kind !== 'final' && carrier.kind !== 'schedule') continue
      const posts = yield* db
        .select({ ts: outboundPosts.platformMessageId, room: conversations.room })
        .from(outboundPosts)
        .innerJoin(conversations, eq(conversations.id, outboundPosts.conversationId))
        .where(eq(outboundPosts.outboundId, carrier.id))
        .orderBy(asc(outboundPosts.id))
      const room = posts[0]?.room
      if (room === undefined) continue
      rewrites.push({
        kind: carrier.kind,
        room,
        body: carrier.body,
        posts: posts.map((p) => p.ts),
        cards: yield* cardsOfOutbound(carrier.id, now),
      })
    }
    return rewrites
  })

/** 押された投稿が、その予定の切り替えのボタンを持つ、この Agent の、この部屋の最後の部分か */
export const lastPartCarries = (agent: string, room: string, ts: string, scheduleId: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db
      .select({
        post: outboundPosts.id,
        outboundId: outboundPosts.outboundId,
        carrier: outboundPosts.conversationId,
        destination: conversations,
      })
      .from(outboundPosts)
      .innerJoin(scheduleCards, eq(scheduleCards.outboundId, outboundPosts.outboundId))
      .innerJoin(schedules, eq(schedules.id, scheduleCards.scheduleId))
      .innerJoin(conversations, eq(conversations.id, schedules.conversationId))
      .innerJoin(carrierConversations, eq(carrierConversations.id, outboundPosts.conversationId))
      .where(
        and(
          eq(outboundPosts.platformMessageId, ts),
          eq(scheduleCards.scheduleId, scheduleId),
          eq(carrierConversations.room, room),
          eq(carrierConversations.agent, agent),
          eq(schedules.agent, agent),
        ),
      )
    if (!row || !switchableIn(toConversation(row.destination), row.carrier)) return false
    const [last] = yield* db
      .select({ id: max(outboundPosts.id) })
      .from(outboundPosts)
      .where(eq(outboundPosts.outboundId, row.outboundId))
    return last?.id === row.post
  })
