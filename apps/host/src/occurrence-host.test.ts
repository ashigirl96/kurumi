import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { type HostClient, readyClient, until } from './testing/client.ts'
import { fakeDocker, startHost } from './testing/harness.ts'

type Ok = Awaited<ReturnType<typeof readyClient>>['ok']

const withDb = <A>(home: string, use: (db: Database) => A) => {
  const db = new Database(join(home, 'kurumi.db'))
  db.run('pragma busy_timeout = 5000')
  try {
    return use(db)
  } finally {
    db.close()
  }
}

const hour = 3_600_000

const addOnce = (
  ok: Ok,
  { name = 'morning check', prompt = 'summarize the inbox', inMs = 2_000 } = {},
) => {
  const scheduledAt = Date.now() + inMs
  return ok((c: HostClient) =>
    c.schedules.add({
      payload: { name, prompt, rule: { kind: 'once', at: new Date(scheduledAt).toISOString() } },
    }),
  ).then((schedule) => ({ schedule, scheduledAt }))
}

const occurrencesOf = async (ok: Ok, id: string) =>
  (await ok((c) => c.schedules.get({ params: { id } }))).occurrences

const firstOccurrence = (ok: Ok, id: string) =>
  until(
    () => occurrencesOf(ok, id),
    (o) => o.length === 1,
  ).then((o) => o[0]!)

test('数秒先の Once の Schedule は、本物の時計で Occurrence を記録し、その Occurrence の新しい Session に Run を始める', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok } = await readyClient(h)
    const { schedule, scheduledAt } = await addOnce(ok)
    expect(await occurrencesOf(ok, schedule.id)).toEqual([])
    expect(await ok((c) => c.sessions.list())).toEqual([])

    const occurrence = await firstOccurrence(ok, schedule.id)
    expect(occurrence).toMatchObject({
      scheduleId: schedule.id,
      scheduledAt,
      outcome: { _tag: 'started', prompt: 'summarize the inbox' },
    })
    expect(occurrence.recordedAt).toBeGreaterThanOrEqual(scheduledAt)
    if (occurrence.outcome._tag !== 'started' || occurrence.outcome.run === undefined)
      throw new Error('the occurrence did not start a run')
    const { id: runId, sessionId } = occurrence.outcome.run

    const run = await ok((c) => c.runs.get({ params: { id: runId } }))
    expect(run.status).toEqual({ _tag: 'running' })
    expect(run.occurrence).toEqual({ id: occurrence.id, scheduleId: schedule.id })
    expect(run.sessionId).toBe(sessionId)
    expect(await ok((c) => c.sessions.list())).toEqual([
      { id: sessionId, createdAt: occurrence.recordedAt, runningRunId: runId },
    ])
    await until(
      () => docker.claudeArgs(),
      (lines) => lines.length === 1,
    )
  } finally {
    await h.stop()
    docker.remove()
  }
}, 30_000)

test('DB への書き込みが続けて失敗する Schedule の同じ失敗は 1 度だけログに出て、ほかの Schedule の処理は続く', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await startHost('http://localhost:5173', docker.env, undefined, true)
  try {
    const { ok } = await readyClient(h)
    const refused = await addOnce(ok, { name: 'refused' })
    const fine = await addOnce(ok, { name: 'fine' })
    const poked = await addOnce(ok, { name: 'poked', inMs: hour })
    withDb(h.home, (db) =>
      db.run(
        `create trigger refuse after insert on occurrences when new.schedule_id = '${refused.schedule.id}' begin select raise(abort, 'the disk is full'); end`,
      ),
    )

    const ran = await firstOccurrence(ok, fine.schedule.id)
    expect(ran.outcome._tag).toBe('started')
    for (let i = 0; i < 4; i++) {
      await ok((c) =>
        c.schedules.set({ params: { id: poked.schedule.id }, payload: { name: `poked ${i}` } }),
      )
      await Bun.sleep(150)
    }

    expect(await occurrencesOf(ok, refused.schedule.id)).toEqual([])
    expect(await ok((c) => c.sessions.list())).toHaveLength(1)
    expect(await ok((c) => c.runs.list())).toHaveLength(1)
    const failures = h
      .logs()
      .split('\n')
      .filter((line) => line.includes(refused.schedule.id) && line.includes('the disk is full'))
    expect(failures).toHaveLength(1)
    expect(h.logs()).not.toContain(fine.schedule.id)
  } finally {
    await h.stop()
    docker.remove()
  }
}, 30_000)
