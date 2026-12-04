import { and, eq, inArray, isNotNull, isNull, lte, ne, or } from 'drizzle-orm'
import { Effect } from 'effect'

import { next } from './schedule-rule.ts'
import {
  type ScheduleRow,
  type SessionTarget,
  effectiveDelivery,
  ensureActiveSession,
  parentAccessOf,
} from './schedule-store.ts'
import {
  conversations,
  inboundMessages,
  occurrences,
  outboundMessages,
  scheduleNotices,
  schedules,
} from './schema.ts'
import { AgentRuntimeDb, type Transaction, isAllowed, resetsOf } from './store.ts'

type Outcome = (typeof occurrences.$inferInsert)['outcome']

const batch = 500

const rootLength = 1000

/** 前の回の起こす行がまだ答えられていないか、根の送信がまだ配達の途中である。根が failed で終われば終わったとみなす */
const previousIsRunning = (tx: Transaction, scheduleId: number) =>
  tx
    .select({ id: occurrences.id })
    .from(occurrences)
    .leftJoin(inboundMessages, eq(inboundMessages.occurrenceId, occurrences.id))
    .leftJoin(outboundMessages, eq(outboundMessages.id, occurrences.rootOutboundId))
    .where(
      and(
        eq(occurrences.scheduleId, scheduleId),
        eq(occurrences.outcome, 'woke'),
        or(
          and(isNotNull(inboundMessages.id), isNull(inboundMessages.outcome)),
          inArray(outboundMessages.state, ['pending', 'sending']),
        ),
      ),
    )
    .limit(1)
    .pipe(Effect.map((rows) => rows.length > 0))

const sweepOne = (id: number, now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [schedule] = yield* tx.select().from(schedules).where(eq(schedules.id, id))
        if (!schedule || schedule.state === 'ended') return undefined
        const expiresAt = schedule.expiresAt
        if (expiresAt !== null && expiresAt.getTime() <= now) {
          yield* tx
            .update(schedules)
            .set({ state: 'ended', endReason: 'expired', nextAt: null })
            .where(eq(schedules.id, id))
          yield* tx
            .insert(scheduleNotices)
            .values({ scheduleId: id, kind: 'expired', eventAt: expiresAt })
            .onConflictDoNothing()
          return { target: undefined, outbound: false, noticeAgent: schedule.agent }
        }
        if (
          schedule.state !== 'active' ||
          schedule.nextAt === null ||
          schedule.nextAt.getTime() > now
        )
          return undefined
        const due: number[] = []
        let at: number | undefined = schedule.nextAt.getTime()
        while (at !== undefined && at <= now) {
          due.push(at)
          at = next(schedule.rule, at)
        }
        const last = due.at(-1)!
        const record = (scheduledAt: number, outcome: Outcome) =>
          tx
            .insert(occurrences)
            .values({
              scheduleId: id,
              scheduledAt: new Date(scheduledAt),
              recordedAt: new Date(now),
              outcome,
            })
            .onConflictDoNothing()
            .returning({ id: occurrences.id })
        const missed = due.slice(0, -1)
        for (let i = 0; i < missed.length; i += batch)
          yield* tx
            .insert(occurrences)
            .values(
              missed.slice(i, i + batch).map((scheduledAt) => ({
                scheduleId: id,
                scheduledAt: new Date(scheduledAt),
                recordedAt: new Date(now),
                outcome: 'late' as const,
              })),
            )
            .onConflictDoNothing()
        const outcome = yield* decide(tx, schedule, last, now)
        const [occurrence] = yield* record(last, outcome)
        let target: SessionTarget | undefined
        let outbound = false
        if (occurrence && outcome === 'woke') {
          const [destination] = yield* tx
            .select()
            .from(conversations)
            .where(eq(conversations.id, schedule.conversationId))
          if (effectiveDelivery(schedule, destination!) === 'new-post') {
            const root = yield* ensureActiveSession(tx, destination!.parentId ?? destination!.id)
            const [sent] = yield* tx
              .insert(outboundMessages)
              .values({
                sessionId: root.id,
                turnId: null,
                kind: 'notice',
                body:
                  schedule.request.length > rootLength
                    ? `${schedule.request.slice(0, rootLength)}…`
                    : schedule.request,
                idempotencyKey: `occurrence-root:${occurrence.id}`,
                state: 'pending',
              })
              .returning({ id: outboundMessages.id })
            yield* tx
              .update(occurrences)
              .set({ rootOutboundId: sent!.id })
              .where(eq(occurrences.id, occurrence.id))
            outbound = true
          } else {
            target = yield* ensureActiveSession(tx, schedule.conversationId)
            yield* tx.insert(inboundMessages).values({
              conversationId: schedule.conversationId,
              platformMessageId: `occurrence:${occurrence.id}`,
              sender: schedule.registrant,
              senderName: schedule.registrantName,
              fromUser: schedule.registrantIsUser,
              mentioned: true,
              wakes: true,
              body: schedule.request,
              receivedAt: new Date(now),
              occurrenceId: occurrence.id,
              afterReset: resetsOf(schedule.conversationId),
            })
          }
        }
        yield* tx
          .update(schedules)
          .set(
            at === undefined
              ? { state: 'ended', endReason: 'done', nextAt: null }
              : { nextAt: new Date(at) },
          )
          .where(eq(schedules.id, id))
        return { target, outbound, noticeAgent: undefined }
      }),
    )
  })

const decide = (tx: Transaction, schedule: ScheduleRow, last: number, now: number) =>
  Effect.gen(function* () {
    if (now - last > schedule.lateLimitMs) return 'late' satisfies Outcome
    if (yield* previousIsRunning(tx, schedule.id)) return 'overlap' satisfies Outcome
    const access = yield* parentAccessOf(tx, schedule.conversationId)
    if (!isAllowed(access, schedule.registrantIsUser)) return 'access' satisfies Outcome
    return 'woke' satisfies Outcome
  })

/** 期限の来た予定を 1 件ずつ別の transaction で処理する。起こす行を書いた Session と、送信の行を積んだか、知らせの行を積んだ Agent を返す */
export const sweepSchedules = (now: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const due = yield* db
      .select({ id: schedules.id })
      .from(schedules)
      .where(
        or(
          and(eq(schedules.state, 'active'), lte(schedules.nextAt, new Date(now))),
          and(ne(schedules.state, 'ended'), lte(schedules.expiresAt, new Date(now))),
        ),
      )
      .orderBy(schedules.nextAt, schedules.id)
    const targets: SessionTarget[] = []
    const noticeAgents = new Set<string>()
    let outbound = false
    for (const { id } of due) {
      const swept = yield* sweepOne(id, now).pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`schedule ${id} sweep failed`, cause).pipe(Effect.as(undefined)),
        ),
      )
      const target = swept?.target
      if (target && !targets.some((t) => t.id === target.id)) targets.push(target)
      outbound ||= swept?.outbound ?? false
      if (swept?.noticeAgent) noticeAgents.add(swept.noticeAgent)
    }
    return { targets, outbound, noticeAgents: [...noticeAgents] }
  })
