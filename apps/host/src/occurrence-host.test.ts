import { expect, test } from 'bun:test'

import { type HostClient, readyClient, until } from './testing/client.ts'
import { fakeDocker } from './testing/harness.ts'

type Ok = Awaited<ReturnType<typeof readyClient>>['ok']

const addOnce = (ok: Ok) => {
  const scheduledAt = Date.now() + 2_000
  return ok((c: HostClient) =>
    c.schedules.add({
      payload: {
        name: 'morning check',
        prompt: 'summarize the inbox',
        rule: { kind: 'once', at: new Date(scheduledAt).toISOString() },
      },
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
  const h = await docker.start()
  try {
    const { ok } = await readyClient(h)
    const { schedule, scheduledAt } = await addOnce(ok)
    expect(await occurrencesOf(ok, schedule.id)).toEqual([])
    expect(await ok((c) => c.sessions.list({ query: {} }))).toEqual([])

    const occurrence = await firstOccurrence(ok, schedule.id)
    expect(occurrence).toMatchObject({
      scheduleId: schedule.id,
      scheduledAt,
      outcome: { _tag: 'started' },
    })
    expect(occurrence.recordedAt).toBeGreaterThanOrEqual(scheduledAt)
    if (occurrence.outcome._tag !== 'started' || occurrence.outcome.run === undefined)
      throw new Error('the occurrence did not start a run')
    const { id: runId, sessionId } = occurrence.outcome.run

    const run = await ok((c) => c.runs.get({ params: { id: runId } }))
    expect(run.status).toEqual({ _tag: 'running' })
    expect(run.occurrence).toEqual({ id: occurrence.id, scheduleId: schedule.id })
    expect(run.sessionId).toBe(sessionId)
    expect((await ok((c) => c.sessions.get({ params: { id: sessionId } }))).messages).toEqual([
      expect.objectContaining({
        text: 'summarize the inbox',
        origin: expect.objectContaining({ _tag: 'occurrence', occurrenceId: occurrence.id }),
        status: { _tag: 'delivered', runId },
      }),
    ])
    expect(await ok((c) => c.sessions.list({ query: {} }))).toEqual([
      { id: sessionId, createdAt: occurrence.recordedAt, agent: 'default', runningRunId: runId },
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
