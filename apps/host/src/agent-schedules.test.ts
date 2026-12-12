import { expect, test } from 'bun:test'

import { Clock, Effect, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { finishedRun, kurumiTest, runIdOf, until } from './testing/kurumi.ts'

const Created = Schema.Struct({ id: Schema.String })
const Listed = Schema.Array(Schema.Struct({ name: Schema.String }))

const once = (name: string, at: number) => ({
  name,
  prompt: `${name} prompt`,
  rule: { kind: 'once', at: new Date(at).toISOString() } as const,
})

test('Agent の Run は Internal API で自分の Agent の Schedule だけを見て変えられ、別の Agent の Schedule の ID は無いものとして扱われ、Run が登録した Schedule の Occurrence はその Agent の Session で Run を始める', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        yield* kurumi.createAgent('work')
        yield* kurumi.addGrant({ connection: 'anthropic', agent: 'work' })
        const personalMessage = yield* kurumi.sendMessage({ text: 'personal' })
        const workMessage = yield* kurumi.sendMessage({ text: 'work', agent: 'work' })
        const personal = yield* t.sandbox.run(0)
        const work = yield* t.sandbox.run(1)
        const at = (yield* Clock.currentTimeMillis) + 2_000

        const made = (run: typeof work, name: string) =>
          run.internal('POST', '/api/schedules', once(name, at)).pipe(
            Effect.map((r) => {
              expect(r.status).toBe(201)
              return Schema.decodeUnknownSync(Created)(JSON.parse(r.body))
            }),
          )
        const mine = yield* made(personal, 'mine')
        const theirs = yield* made(work, 'theirs')
        const names = (run: typeof work) =>
          run
            .internal('GET', '/api/schedules')
            .pipe(
              Effect.map((r) =>
                Schema.decodeUnknownSync(Listed)(JSON.parse(r.body)).map((s) => s.name),
              ),
            )
        expect(yield* names(personal)).toEqual(['mine'])
        expect(yield* names(work)).toEqual(['theirs'])

        for (const [method, path, body] of [
          ['GET', `/api/schedules/${theirs.id}`],
          ['PATCH', `/api/schedules/${theirs.id}`, { name: 'taken' }],
          ['POST', `/api/schedules/${theirs.id}/pause`],
          ['POST', `/api/schedules/${theirs.id}/resume`],
          ['DELETE', `/api/schedules/${theirs.id}`],
        ] as const)
          expect([method, (yield* personal.internal(method, path, body)).status]).toEqual([
            method,
            404,
          ])
        const untouched = (yield* kurumi.getSchedule(theirs.id, undefined)).schedule
        expect(untouched).toMatchObject({ name: 'theirs', status: 'active' })

        expect(
          (yield* personal.internal('PATCH', `/api/schedules/${mine.id}`, { name: 'renamed' }))
            .status,
        ).toBe(200)
        expect((yield* kurumi.getSchedule(mine.id, undefined)).schedule.name).toBe('renamed')

        yield* TestClock.adjust(2_000)
        const [occurrence] = yield* until(
          Effect.map(kurumi.getSchedule(theirs.id, undefined), (d) => d.occurrences),
          (o) => o.length === 1,
        )
        if (occurrence?.outcome._tag !== 'started' || occurrence.outcome.run === undefined)
          throw new Error('the occurrence did not start a run')
        const { sessionId } = occurrence.outcome.run
        expect((yield* kurumi.getSession(sessionId)).session.agent).toBe('work')
        const started = t.sandbox.runs().find((r) => r.sessionId === sessionId)!
        expect(started.agentId).toBe(work.agentId)
        expect(started.agentId).not.toBe(personal.agentId)

        for (const [run, message] of [
          [personal, personalMessage],
          [work, workMessage],
        ] as const) {
          run.read()
          run.answer('ok')
          yield* finishedRun(kurumi, runIdOf(message))
        }
      }),
    { testClock: true },
  ))

test('Host API は Agent を選んで Schedule を登録でき、省くと Default Agent に属し、後で Default Agent を替えても変わらず、一覧は Agent で絞れる。Agent の Occurrence は Agent の Session でその Agent の Grant の Run を始める', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        yield* kurumi.createAgent('work')
        yield* kurumi.addGrant({ connection: 'anthropic', agent: 'work' })
        const at = (yield* Clock.currentTimeMillis) + 2_000
        const plain = yield* kurumi.addScheduleToAgent(once('plain', at))
        const chosen = yield* kurumi.addScheduleToAgent(once('chosen', at), 'work')
        expect([plain.agent, chosen.agent]).toEqual(['default', 'work'])

        yield* kurumi.setDefaultAgent('work')
        const later = yield* kurumi.addScheduleToAgent(once('later', at))
        expect(later.agent).toBe('work')
        expect((yield* kurumi.getSchedule(plain.id, undefined)).schedule.agent).toBe('default')

        const names = (agent?: string) =>
          kurumi
            .listSchedulesOfAgent(agent)
            .pipe(Effect.map((l) => l.map((s) => s.name).toSorted()))
        expect(yield* names()).toEqual(['chosen', 'later', 'plain'])
        expect(yield* names('work')).toEqual(['chosen', 'later'])
        expect(yield* names('default')).toEqual(['plain'])
        expect(yield* Effect.flip(names('nobody'))).toMatchObject({ _tag: 'AgentNotFound' })
        expect(
          yield* Effect.flip(kurumi.addScheduleToAgent(once('x', at), 'nobody')),
        ).toMatchObject({ _tag: 'AgentNotFound' })

        const changed = yield* kurumi.setSchedule(plain.id, { name: 'renamed' }, undefined)
        expect(changed.agent).toBe('default')

        yield* TestClock.adjust(2_000)
        const [occurrence] = yield* until(
          Effect.map(kurumi.getSchedule(chosen.id, undefined), (d) => d.occurrences),
          (o) => o.length === 1,
        )
        if (occurrence?.outcome._tag !== 'started' || occurrence.outcome.run === undefined)
          throw new Error('the occurrence did not start a run')
        const { sessionId } = occurrence.outcome.run
        expect((yield* kurumi.getSession(sessionId)).session.agent).toBe('work')
      }),
    { testClock: true },
  ))
