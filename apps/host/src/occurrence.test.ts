import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { formatInZone, type Occurrence } from '@kurumi/host-api'
import { Clock, Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import type { Kurumi } from './kurumi.ts'
import type { FakeRun } from './testing/fake-sandbox.ts'
import { finishedRun, kurumiTest, quiesce, runIdOf, settled, until } from './testing/kurumi.ts'

type Host = Kurumi['Service']

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone

const addOnce = (kurumi: Host, { name = 'morning check', prompt = 'summarize the inbox' } = {}) =>
  Effect.gen(function* () {
    const scheduledAt = (yield* Clock.currentTimeMillis) + 2_000
    const schedule = yield* kurumi.addSchedule(
      {
        name,
        prompt,
        rule: { kind: 'once', at: new Date(scheduledAt).toISOString() },
      },
      undefined,
    )
    return { schedule, scheduledAt }
  })

const started = (o: Occurrence) => {
  if (o.outcome._tag !== 'started' || o.outcome.run === undefined)
    throw new Error(`occurrence ${o.id} did not start a run`)
  return o.outcome.run
}

const fire = (kurumi: Host, id: string) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(2_000)
    const [occurrence] = yield* until(
      Effect.map(kurumi.getSchedule(id, undefined), (d) => d.occurrences),
      (o) => o.length === 1,
    )
    return occurrence!
  })

const occurrencesOf = (kurumi: Host, id: string) =>
  Effect.map(kurumi.getSchedule(id, undefined), (d) => d.occurrences)

const texts = (run: FakeRun) => run.prompts().read.map((p) => p.text)

test('数秒先の Once の Schedule の Occurrence は、新しい Session に依頼の文を Occurrence の Request として書き、Run はその Request だけを受け取り、最初の Reply でその Request に答えて成功で終わる。Schedule を消しても、Request は出どころを持ち続ける', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        const { schedule, scheduledAt } = yield* addOnce(kurumi)
        expect(yield* occurrencesOf(kurumi, schedule.id)).toEqual([])
        expect(yield* kurumi.listSessions()).toEqual([])

        const occurrence = yield* fire(kurumi, schedule.id)
        expect(occurrence).toMatchObject({
          scheduleId: schedule.id,
          scheduledAt,
          outcome: { _tag: 'started' },
        })
        expect(occurrence.outcome).not.toHaveProperty('prompt')
        expect(occurrence.id).toMatch(uuid)
        expect(occurrence.recordedAt).toBeGreaterThanOrEqual(scheduledAt)
        const { id: runId, sessionId } = started(occurrence)

        const [request] = (yield* kurumi.getSession(sessionId)).messages
        if (request?._tag !== 'request') throw new Error('the session has no schedule request')
        const origin = {
          _tag: 'occurrence',
          scheduleId: schedule.id,
          scheduleName: 'morning check',
          scheduledAt,
          occurrenceId: occurrence.id,
          scheduleRemoved: false,
        }
        expect(request).toMatchObject({
          text: 'summarize the inbox',
          receivedAt: occurrence.recordedAt,
          origin,
          status: { _tag: 'delivered', runId },
        })
        expect(request.id).toMatch(uuid)

        const agent = yield* t.sandbox.run(0)
        agent.read()
        expect(agent.prompts().read.map((p) => p.id)).toEqual([request.id])
        const [preamble, ...rest] = texts(agent)[0]!.split('\n\n')
        expect(preamble).toContain('morning check')
        expect(preamble).toContain(schedule.id)
        expect(preamble).toContain(formatInZone(scheduledAt, hostZone))
        expect(rest.join('\n\n')).toBe('summarize the inbox')
        agent.answer('done')

        const run = yield* finishedRun(kurumi, runId)
        expect(run.status).toEqual({ _tag: 'succeeded' })
        expect(run.occurrence).toEqual({ id: occurrence.id, scheduleId: schedule.id })
        expect(run.replies).toEqual([
          expect.objectContaining({ runId, ok: true, requestIds: [request.id], text: 'done' }),
        ])
        expect((yield* kurumi.listRuns).find((r) => r.id === runId)?.occurrence).toEqual(
          run.occurrence,
        )

        const detail = yield* kurumi.getSession(sessionId)
        expect(detail).not.toHaveProperty('occurrence')
        expect(detail.messages).toEqual([
          expect.objectContaining({
            _tag: 'request',
            id: request.id,
            origin,
            status: { _tag: 'answered', runId, replyId: run.replies[0]!.id },
          }),
          run.replies[0],
        ])
        expect(detail.messages[0]).toEqual(yield* kurumi.getRequest(request.id))
        expect(detail.runs.map((r) => r.id)).toEqual([runId])
        expect(yield* kurumi.listSessions()).toEqual([
          { id: sessionId, createdAt: occurrence.recordedAt, agent: 'default' },
        ])
        expect((yield* kurumi.getSchedule(schedule.id, undefined)).schedule).toMatchObject({
          status: 'ended',
          next: [],
        })

        yield* kurumi.removeSchedule(schedule.id, undefined)
        const kept = yield* kurumi.getRun(runId)
        expect(kept.status).toEqual({ _tag: 'succeeded' })
        expect(kept.occurrence).toBeUndefined()
        expect((yield* kurumi.getSession(sessionId)).messages[0]).toMatchObject({
          text: 'summarize the inbox',
          origin: { ...origin, scheduleRemoved: true },
          status: { _tag: 'answered' },
        })
      }),
    { testClock: true },
  ))

test('Occurrence の Run が動いている間に Host を kill -9 で止めて起こし直すと、Run は中断（host）になり、同じ回の Run は始まらない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const first = yield* t.open()
        const { schedule, scheduledAt } = yield* addOnce(first.kurumi)
        const before = yield* fire(first.kurumi, schedule.id)
        yield* t.sandbox.run(0)
        const image = t.crashImage()
        yield* first.stop

        const again = yield* t.open(image)
        const run = yield* finishedRun(again.kurumi, started(before).id)
        expect(run.status).toEqual({ _tag: 'interrupted', by: 'host' })
        expect(run.occurrence).toEqual({ id: before.id, scheduleId: schedule.id })

        yield* TestClock.adjust('1 hour')
        yield* quiesce
        const [occurrence, ...others] = yield* occurrencesOf(again.kurumi, schedule.id)
        expect(others).toEqual([])
        expect(occurrence).toMatchObject({ id: before.id, scheduledAt })
        expect(started(occurrence!).status).toEqual({ _tag: 'interrupted', by: 'host' })
        expect(yield* again.kurumi.listRuns).toHaveLength(1)
        expect(yield* again.kurumi.listSessions()).toHaveLength(1)
        expect(t.sandbox.runs()).toHaveLength(1)
      }),
    { testClock: true },
  ))

test('Occurrence の Run が動いている間に Session へ送った Message は、その Run に渡らず待ちになり、その Run が成功で終わった後の次の Run が処理する', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        const { schedule } = yield* addOnce(kurumi)
        const occurrence = yield* fire(kurumi, schedule.id)
        const { id: occurrenceRun, sessionId } = started(occurrence)
        const scheduled = yield* t.sandbox.run(0)

        const message = yield* kurumi.sendMessage({ text: 'and one more thing', sessionId })
        expect(message.status).toEqual({ _tag: 'pending', scheduled: true })
        const [request] = (yield* kurumi.getSession(sessionId)).messages
        expect(scheduled.prompts().unread.map((p) => p.id)).toEqual([request!.id])

        scheduled.read()
        scheduled.answer('scheduled answer')
        const next = yield* t.sandbox.run(1)
        next.read()
        next.answer('follow-up answer')
        const done = yield* settled(kurumi, message.id)
        if (done.status._tag !== 'answered') throw new Error('the message was not answered')
        expect(done.status.runId).not.toBe(occurrenceRun)
        expect(done.reply).toMatchObject({ text: 'follow-up answer', requestIds: [message.id] })
        expect(next.prompts().read.map((p) => p.id)).toEqual([message.id])

        const detail = yield* kurumi.getSession(sessionId)
        expect(detail.runs.map((r) => r.id)).toEqual([done.status.runId, occurrenceRun])
        const [, first] = detail.runs
        expect(first!.status).toEqual({ _tag: 'succeeded' })
        expect(first!.replies).toEqual([
          expect.objectContaining({ text: 'scheduled answer', requestIds: [request!.id] }),
        ])
        expect(detail.runs[0]!.occurrence).toBeUndefined()
      }),
    { testClock: true },
  ))

test('止めた Occurrence の Run は、自動でやり直されず、止める前に送った Message も自分からは始めない。次に Message を送ると、待っていた Message も一緒に処理される', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        const { schedule } = yield* addOnce(kurumi)
        const occurrence = yield* fire(kurumi, schedule.id)
        const { id: runId, sessionId } = started(occurrence)
        yield* t.sandbox.run(0)
        const waiting = yield* kurumi.sendMessage({ text: 'waits for the next run', sessionId })
        expect(waiting.status).toEqual({ _tag: 'pending', scheduled: true })

        const stopped = yield* kurumi.cancelRun(runId)
        expect(stopped.status).toEqual({ _tag: 'interrupted', by: 'user' })
        expect((yield* kurumi.getRequest(waiting.id)).status).toEqual({
          _tag: 'pending',
          scheduled: false,
        })
        yield* TestClock.adjust('1 hour')
        yield* quiesce
        expect(t.sandbox.runs()).toHaveLength(1)
        expect(yield* kurumi.listRuns).toHaveLength(1)

        const next = yield* kurumi.sendMessage({ text: 'and now', sessionId })
        const agent = yield* t.sandbox.run(1)
        agent.read()
        agent.answer('both')
        const [first, second] = yield* Effect.all([
          settled(kurumi, waiting.id),
          settled(kurumi, next.id),
        ])
        expect(first.status).toMatchObject({ _tag: 'answered' })
        expect(second.status).toMatchObject({ _tag: 'answered' })
        expect(texts(agent)).toEqual(['waits for the next run', 'and now'])
        expect(yield* occurrencesOf(kurumi, schedule.id)).toHaveLength(1)
      }),
    { testClock: true },
  ))

test('Occurrence の Run を止めている最中に送った Message は、止め終わった後の次の Run が、止める前から待っていた Message と一緒に処理する', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        t.sandbox.interrupts('ignore')
        const { kurumi } = yield* t.open()
        const { schedule } = yield* addOnce(kurumi)
        const { id: runId, sessionId } = started(yield* fire(kurumi, schedule.id))
        const scheduled = yield* t.sandbox.run(0)
        const before = yield* kurumi.sendMessage({ text: 'before the stop', sessionId })

        const stopping = yield* Effect.forkChild(kurumi.cancelRun(runId))
        yield* Deferred.await(scheduled.interrupted)
        const during = yield* kurumi.sendMessage({ text: 'during the stop', sessionId })
        expect(during.status).toEqual({ _tag: 'pending', scheduled: true })

        yield* TestClock.adjust('5 seconds')
        expect((yield* Fiber.join(stopping)).status).toEqual({ _tag: 'interrupted', by: 'user' })
        const agent = yield* t.sandbox.run(1)
        agent.read()
        agent.answer('both')
        const [a, b] = yield* Effect.all([settled(kurumi, before.id), settled(kurumi, during.id)])
        expect(runIdOf(a)).toBe(runIdOf(b))
        expect(runIdOf(a)).not.toBe(runId)
        expect(texts(agent)).toEqual(['before the stop', 'during the stop'])
      }),
    { testClock: true },
  ))

test('Agent が途中で落ちた Occurrence の Run は失敗になり、自動でやり直されない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        const { schedule } = yield* addOnce(kurumi)
        const occurrence = yield* fire(kurumi, schedule.id)
        const agent = yield* t.sandbox.run(0)
        agent.read()
        agent.crash()
        const run = yield* finishedRun(kurumi, started(occurrence).id)
        expect(run.status._tag).toBe('failed')
        expect(run.occurrence).toEqual({ id: occurrence.id, scheduleId: schedule.id })

        yield* TestClock.adjust('1 hour')
        yield* quiesce
        expect(t.sandbox.runs()).toHaveLength(1)
        expect(yield* kurumi.listRuns).toHaveLength(1)
        expect(yield* occurrencesOf(kurumi, schedule.id)).toHaveLength(1)
      }),
    { testClock: true },
  ))

test('Occurrence の Run は、どの Request も示さない処理の結果では締め切らず、その後の Reply で Occurrence の Request に答えて成功で終わる', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        const { schedule } = yield* addOnce(kurumi)
        const { id: runId, sessionId } = started(yield* fire(kurumi, schedule.id))
        const agent = yield* t.sandbox.run(0)
        agent.read()
        agent.answer('background task finished', { ids: [] })
        yield* quiesce
        expect((yield* kurumi.getRun(runId)).status._tag).toBe('running')

        agent.answer('done')
        const run = yield* finishedRun(kurumi, runId)
        expect(run.status).toEqual({ _tag: 'succeeded' })
        expect(run.results.map((r) => r.text)).toEqual(['background task finished'])
        expect((yield* kurumi.getSession(sessionId)).messages.map((m) => m._tag)).toEqual([
          'request',
          'reply',
        ])
      }),
    { testClock: true },
  ))

const scheduleRequestOf = (kurumi: Host, sessionId: string) =>
  Effect.map(kurumi.getSession(sessionId), (d) => {
    const [request] = d.messages
    if (request?._tag !== 'request' || request.origin._tag !== 'occurrence')
      throw new Error(`session ${sessionId} does not start with a schedule request`)
    return request
  })

test('準備で失敗した Occurrence の Run の Request は、Agent が読んでいなくても返事なしになり、その Session に後で利用者が送った Request の Run には渡らない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        t.sandbox.failSetup('the agent sandbox could not start')
        const { schedule } = yield* addOnce(kurumi)
        const { id: runId, sessionId } = started(yield* fire(kurumi, schedule.id))
        const run = yield* finishedRun(kurumi, runId)
        expect(run.status).toEqual({
          _tag: 'failed',
          reason: 'the agent sandbox could not start',
        })
        const request = yield* scheduleRequestOf(kurumi, sessionId)
        expect(request.status).toEqual({ _tag: 'unanswered', runId })

        t.sandbox.failSetup(undefined)
        const later = yield* kurumi.sendMessage({ text: 'try again', sessionId })
        const agent = yield* t.sandbox.run(1)
        expect(agent.prompts().unread.map((p) => p.id)).toEqual([later.id])
        agent.read()
        agent.answer('tried')
        expect((yield* settled(kurumi, later.id)).reply?.requestIds).toEqual([later.id])
        expect((yield* kurumi.getRequest(request.id)).status).toEqual({
          _tag: 'unanswered',
          runId,
        })
      }),
    { testClock: true },
  ))

test('Agent が Request を読まずに Host が kill -9 で止まった Occurrence の Run の Request は、起こし直すと返事なしになり、後の利用者の Run に渡らない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const first = yield* t.open()
        const { schedule } = yield* addOnce(first.kurumi)
        const { id: runId, sessionId } = started(yield* fire(first.kurumi, schedule.id))
        yield* t.sandbox.run(0)
        const image = t.crashImage()
        yield* first.stop

        const { kurumi } = yield* t.open(image)
        const request = yield* scheduleRequestOf(kurumi, sessionId)
        expect(request.status).toEqual({ _tag: 'unanswered', runId })

        const later = yield* kurumi.sendMessage({ text: 'after the crash', sessionId })
        const agent = yield* t.sandbox.run(1)
        expect(agent.prompts().unread.map((p) => p.id)).toEqual([later.id])
      }),
    { testClock: true },
  ))

const onDb = (home: string, sql: string) => {
  const db = new Database(join(home, 'kurumi.db'))
  db.run(sql)
  db.close()
}

test('Occurrence の Run は、Schedule の Agent の新しい Session で始まる', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi, home } = yield* t.open()
        const { schedule } = yield* addOnce(kurumi)
        onDb(
          home,
          `insert into agents (id, name, created_at) values ('other', 'other', 1);
           update schedules set agent_id = 'other' where id = '${schedule.id}'`,
        )
        const { sessionId } = started(yield* fire(kurumi, schedule.id))
        const agent = yield* t.sandbox.run(0)
        expect(agent.agentId).toBe('other')
        const db = new Database(join(home, 'kurumi.db'), { readonly: true })
        expect(
          db
            .query<{ agent_id: string }, [string]>('select agent_id from sessions where id = ?')
            .get(sessionId)?.agent_id,
        ).toBe('other')
        db.close()
        agent.answer('done')
      }),
    { testClock: true },
  ))

const refuseOccurrences = (
  home: string,
  scheduleIds: readonly string[],
  reason = 'the disk is full',
) =>
  onDb(
    home,
    `create trigger refuse after insert on occurrences when new.schedule_id in (${scheduleIds.map((id) => `'${id}'`).join(', ')}) begin select raise(abort, '${reason}'); end`,
  )

const allowOccurrences = (home: string) => onDb(home, 'drop trigger refuse')

test('Occurrence の書き込みが失敗する Schedule は、同じ失敗を 1 度だけログに出し、見回りが毎分やり直して、書き込みが直った後に予定の時刻の Occurrence を 1 度だけ記録する。見回りでその前と後に処理される Schedule の Run は始まる', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi, home } = yield* t.open()
        const before = yield* addOnce(kurumi, { name: 'before' })
        const refused = yield* addOnce(kurumi, { name: 'refused' })
        const after = yield* addOnce(kurumi, { name: 'after' })
        refuseOccurrences(home, [refused.schedule.id])

        yield* TestClock.adjust(2_000)
        for (const fine of [before, after]) {
          const [ran] = yield* until(occurrencesOf(kurumi, fine.schedule.id), (o) => o.length === 1)
          expect(ran!.outcome._tag).toBe('started')
        }
        yield* t.sandbox.run(1)
        for (let i = 0; i < 5; i++) {
          yield* TestClock.adjust('1 minute')
          yield* quiesce
        }
        expect(yield* occurrencesOf(kurumi, refused.schedule.id)).toEqual([])
        expect(t.sandbox.runs()).toHaveLength(2)
        expect(t.warnings().filter((w) => w.includes(refused.schedule.id))).toHaveLength(1)

        allowOccurrences(home)
        yield* TestClock.adjust('1 minute')
        const [recorded] = yield* until(
          occurrencesOf(kurumi, refused.schedule.id),
          (o) => o.length === 1,
        )
        expect(recorded).toMatchObject({
          scheduledAt: refused.scheduledAt,
          outcome: { _tag: 'started' },
        })
        yield* t.sandbox.run(2)
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust('1 minute')
          yield* quiesce
        }
        expect(yield* occurrencesOf(kurumi, refused.schedule.id)).toHaveLength(1)
        expect(t.sandbox.runs()).toHaveLength(3)
      }),
    { testClock: true, expectWarnings: ['the disk is full'] },
  ))

test('書き込みの失敗の警告は、Schedule と失敗の文ごとに 1 度出て、直った後にまた同じ失敗をすると、その失敗もログに出る', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi, home } = yield* t.open()
        const add = (name: string) =>
          kurumi.addSchedule(
            {
              name,
              prompt: 'p',
              rule: { kind: 'cron', expression: '* * * * *', timeZone: 'UTC' },
            },
            undefined,
          )
        const [a, b] = yield* Effect.all([add('a'), add('b')])
        const failures = (id: string) =>
          Effect.sync(() => t.warnings().filter((w) => w.includes(id)).length)
        refuseOccurrences(home, [a.id, b.id])
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust('1 minute')
          yield* quiesce
        }
        expect(yield* failures(a.id)).toBe(1)
        expect(yield* failures(b.id)).toBe(1)

        allowOccurrences(home)
        refuseOccurrences(home, [a.id], 'the disk is locked')
        yield* TestClock.adjust('1 minute')
        yield* until(failures(a.id), (n) => n === 2)

        allowOccurrences(home)
        yield* TestClock.adjust('1 minute')
        yield* until(occurrencesOf(kurumi, a.id), (o) => o.length === 1)

        refuseOccurrences(home, [a.id], 'the disk is locked')
        yield* TestClock.adjust('1 minute')
        yield* until(failures(a.id), (n) => n === 3)
      }),
    { testClock: true, expectWarnings: ['the disk is full', 'the disk is locked'] },
  ))
