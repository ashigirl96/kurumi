import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { formatInZone, HostApi, type Occurrence } from '@kurumi/host-api'
import { Effect, flow } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

import { fakeDocker, startHost } from './testing.ts'

type Client = HttpApiClient.ForApi<typeof HostApi>

/** 同じ Kurumi Home で起こし直した Host では、Connection は残っていて、足し直しは断られるだけでよい */
const clientOf = async (h: { readonly url: string; readonly token: string }) => {
  const call = <A, E>(f: (c: Client) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      HttpApiClient.make(HostApi, {
        baseUrl: h.url,
        transformClient: HttpClient.mapRequest(flow(HttpClientRequest.bearerToken(h.token))),
      }).pipe(Effect.flatMap(f), Effect.result, Effect.provide(FetchHttpClient.layer)),
    )
  await call((c) =>
    c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }),
  )
  return {
    ok: async <A, E>(f: (c: Client) => Effect.Effect<A, E>) => {
      const r = await call(f)
      if (r._tag === 'Failure') throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`)
      return r.success
    },
  }
}

type Ok = Awaited<ReturnType<typeof clientOf>>['ok']

const until = async <A>(read: () => Promise<A> | A, done: (a: A) => boolean) => {
  for (let i = 0; i < 100; i++) {
    const a = await read()
    if (done(a)) return a
    await Bun.sleep(100)
  }
  throw new Error('timed out')
}

const withDb = <A>(home: string, use: (db: Database) => A) => {
  const db = new Database(join(home, 'kurumi.db'))
  db.run('pragma busy_timeout = 5000')
  try {
    return use(db)
  } finally {
    db.close()
  }
}

const send = (text: string, sessionId: string) => (c: Client) =>
  c.messages.send({ payload: { text, sessionId } })

const answered = (ok: Ok, id: string) =>
  until(
    () => ok((c) => c.messages.get({ params: { id } })),
    (m) => m.status._tag === 'answered' || m.status._tag === 'unanswered',
  )

/** 毎日、`msAgo` 前の分に当たる UTC の時刻の規則。今から見て必ず過ぎた予定の時刻になる */
const dailyAt = (msAgo: number) => {
  const t = new Date(Date.now() - msAgo)
  return {
    kind: 'cron',
    expression: `${t.getUTCMinutes()} ${t.getUTCHours()} * * *`,
    timeZone: 'UTC',
  } as const
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const tokyo = 'Asia/Tokyo'
const hour = 3_600_000
const day = 24 * hour

/** 数秒先の一度限りの Schedule。Host が止まっていない限り、予定の時刻の数秒後に Run が始まる */
const addOnce = (
  ok: Ok,
  { name = 'morning check', prompt = 'summarize the inbox', inMs = 2_000, maxLatenessMs = 0 } = {},
) => {
  const at = new Date(Date.now() + inMs).toISOString()
  return ok((c) =>
    c.schedules.add({
      payload: {
        name,
        prompt,
        rule: { kind: 'once', at },
        ...(maxLatenessMs === 0 ? {} : { maxLatenessMs }),
      },
    }),
  ).then((schedule) => ({ schedule, at, scheduledAt: Date.parse(at) }))
}

const detailOf = (ok: Ok, id: string) => ok((c) => c.schedules.get({ params: { id } }))

const occurrencesOf = async (ok: Ok, id: string) => (await detailOf(ok, id)).occurrences

const started = (o: Occurrence) => {
  if (o.outcome._tag !== 'started' || o.outcome.run === undefined)
    throw new Error(`occurrence ${o.id} did not start a run`)
  return o.outcome.run
}

const finishedRun = (ok: Ok, id: string) =>
  until(
    () => ok((c) => c.runs.get({ params: { id } })),
    (r) => r.status._tag !== 'running',
  )

const firstOccurrence = (ok: Ok, id: string) =>
  until(
    () => occurrencesOf(ok, id),
    (o) => o.length === 1,
  ).then((o) => o[0]!)

test('数秒先の Once の Schedule は、Occurrence を記録し、新しい Session の Run が依頼の文を 1 つの入力として受け取り、最初の result で入力を閉じて Reply を Run に結び、成功で終わる', async () => {
  const docker = fakeDocker()
  const h = await startHost('http://localhost:5173', { ...docker.env, TZ: tokyo })
  try {
    const { ok } = await clientOf(h)
    const { schedule, at, scheduledAt } = await addOnce(ok)
    expect(await occurrencesOf(ok, schedule.id)).toEqual([])
    expect(await ok((c) => c.sessions.list())).toEqual([])

    const occurrence = await firstOccurrence(ok, schedule.id)
    expect(occurrence).toMatchObject({
      scheduleId: schedule.id,
      scheduledAt,
      outcome: { _tag: 'started', prompt: 'summarize the inbox' },
    })
    expect(occurrence.id).toMatch(uuid)
    expect(occurrence.recordedAt).toBeGreaterThanOrEqual(scheduledAt)
    const { id: runId, sessionId } = started(occurrence)

    const run = await finishedRun(ok, runId)
    expect(run.status).toEqual({ _tag: 'succeeded' })
    expect(run.occurrence).toEqual({ id: occurrence.id, scheduleId: schedule.id })
    expect(run.replies).toEqual([
      expect.objectContaining({ runId, ok: true, messageIds: [], text: expect.any(String) }),
    ])
    expect((await ok((c) => c.runs.list())).find((r) => r.id === runId)?.occurrence).toEqual(
      run.occurrence,
    )

    const received = docker.received()
    expect(received).toHaveLength(1)
    expect(received[0]!.uuid).toBe(occurrence.id)
    const [preamble, ...rest] = received[0]!.text.split('\n\n')
    expect(preamble).toContain('morning check')
    expect(preamble).toContain(schedule.id)
    expect(preamble).toContain(formatInZone(scheduledAt, tokyo))
    expect(rest.join('\n\n')).toBe('summarize the inbox')
    expect(run.replies[0]!.text).toBe(`reply to: ${received[0]!.text}`)
    expect(docker.claudeArgs()).toHaveLength(1)

    const detail = await ok((c) => c.sessions.get({ params: { id: sessionId } }))
    expect(detail.occurrence).toEqual({
      id: occurrence.id,
      scheduleId: schedule.id,
      scheduledAt,
      prompt: 'summarize the inbox',
    })
    expect(detail.messages).toEqual([])
    expect(detail.replies).toEqual(run.replies)
    expect(detail.runs.map((r) => r.id)).toEqual([runId])
    expect(await ok((c) => c.sessions.list())).toEqual([
      { id: sessionId, createdAt: occurrence.recordedAt },
    ])

    expect((await detailOf(ok, schedule.id)).schedule).toMatchObject({ status: 'ended', next: [] })
    expect(new Date(at).getTime()).toBe(scheduledAt)

    await ok((c) => c.schedules.remove({ params: { id: schedule.id } }))
    const kept = await ok((c) => c.runs.get({ params: { id: runId } }))
    expect(kept.status).toEqual({ _tag: 'succeeded' })
    expect(kept.occurrence).toBeUndefined()
    expect(
      (await ok((c) => c.sessions.get({ params: { id: sessionId } }))).occurrence,
    ).toBeUndefined()
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Host を予定の時刻の前に止めて遅れの上限を過ぎてから起こすと、見送り（late）が 1 つだけ記録されて Run は始まらず、上限の内に起こすと Run が始まる', async () => {
  const docker = fakeDocker()
  const first = await docker.start()
  try {
    const { ok } = await clientOf(first)
    const late = await addOnce(ok, { name: 'late', maxLatenessMs: 1_000 })
    const within = await addOnce(ok, { name: 'within', maxLatenessMs: hour })
    await first.terminate()
    await Bun.sleep(Math.max(late.scheduledAt, within.scheduledAt) + 1_500 - Date.now())

    const again = await docker.start(first.home)
    try {
      const after = await clientOf(again)
      const skipped = await firstOccurrence(after.ok, late.schedule.id)
      expect(skipped).toMatchObject({
        scheduledAt: late.scheduledAt,
        outcome: { _tag: 'skipped', reason: 'late' },
      })
      const ran = await firstOccurrence(after.ok, within.schedule.id)
      expect(ran).toMatchObject({ scheduledAt: within.scheduledAt, outcome: { _tag: 'started' } })
      const run = await finishedRun(after.ok, started(ran).id)
      expect(run.status).toEqual({ _tag: 'succeeded' })

      await Bun.sleep(500)
      expect(await occurrencesOf(after.ok, late.schedule.id)).toEqual([skipped])
      expect((await occurrencesOf(after.ok, within.schedule.id)).map((o) => o.id)).toEqual([ran.id])
      expect(await after.ok((c) => c.runs.list())).toHaveLength(1)
      expect(await after.ok((c) => c.sessions.list())).toHaveLength(1)
      expect(docker.received()).toHaveLength(1)
      for (const id of [late.schedule.id, within.schedule.id])
        expect((await detailOf(after.ok, id)).schedule.status).toBe('ended')
    } finally {
      await again.stop()
    }
  } finally {
    docker.remove()
  }
})

test('長く止まっていた Schedule は、過ぎた予定の時刻が何回分あっても、最新の 1 回だけを Occurrence にして Run を 1 つ始める', async () => {
  const docker = fakeDocker()
  const first = await docker.start()
  try {
    const { ok } = await clientOf(first)
    const added = await ok((c) =>
      c.schedules.add({
        payload: {
          name: 'midnight',
          prompt: 'p',
          rule: { kind: 'cron', expression: '0 0 * * *', timeZone: 'UTC' },
          maxLatenessMs: 3 * day,
        },
      }),
    )
    await first.terminate()
    // 登録が 10 日前だったことにする。止まっていた間に、毎日 0 時が 10 回分過ぎた
    withDb(first.home, (db) => db.query('update schedules set since = since - ?').run(10 * day))

    const again = await docker.start(first.home)
    try {
      const after = await clientOf(again)
      const occurrence = await firstOccurrence(after.ok, added.id)
      const now = Date.now()
      expect(occurrence.scheduledAt % day).toBe(0)
      expect(now - occurrence.scheduledAt).toBeLessThan(day + 60_000)
      expect(occurrence.outcome._tag).toBe('started')
      await finishedRun(after.ok, started(occurrence).id)
      expect(await after.ok((c) => c.runs.list())).toHaveLength(1)
      expect((await occurrencesOf(after.ok, added.id)).map((o) => o.id)).toEqual([occurrence.id])
    } finally {
      await again.stop()
    }
  } finally {
    docker.remove()
  }
})

test('Occurrence の行を書いた直後に Host を kill -9 で止めて起こし直すと、Run は中断（host）になり、同じ回の Run は始まらない', async () => {
  const docker = fakeDocker()
  docker.holdImage()
  const first = await docker.start()
  try {
    const { ok } = await clientOf(first)
    const { schedule, scheduledAt } = await addOnce(ok)
    // Run の記録を書いた後、Agent Sandbox を作る最初の docker で止まっている
    await until(docker.imageHeld, Boolean)
    const before = await firstOccurrence(ok, schedule.id)
    expect(started(before).status).toEqual({ _tag: 'running' })
    expect(docker.claudeArgs()).toEqual([])
    await first.kill()
    docker.holdImage(false)

    const again = await docker.start(first.home)
    try {
      const after = await clientOf(again)
      const run = await finishedRun(after.ok, started(before).id)
      expect(run.status).toEqual({ _tag: 'interrupted', by: 'host' })
      expect(run.occurrence).toEqual({ id: before.id, scheduleId: schedule.id })

      await Bun.sleep(1_000)
      const [occurrence, ...others] = await occurrencesOf(after.ok, schedule.id)
      expect(others).toEqual([])
      expect(occurrence).toMatchObject({ id: before.id, scheduledAt })
      expect(started(occurrence!).status).toEqual({ _tag: 'interrupted', by: 'host' })
      expect(await after.ok((c) => c.runs.list())).toHaveLength(1)
      expect(await after.ok((c) => c.sessions.list())).toHaveLength(1)
      expect(docker.claudeArgs()).toEqual([])
      expect(docker.received()).toEqual([])
    } finally {
      await again.stop()
    }
  } finally {
    docker.holdImage(false)
    docker.remove()
  }
})

test('登録・規則の変更より前の予定の時刻では Run が始まらず、一時停止の間は Occurrence が書かれず、再開しても止めていた間の時刻は処理されない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const added = await ok((c) =>
      c.schedules.add({
        payload: {
          name: 'earlier today',
          prompt: 'p',
          rule: dailyAt(3 * 60_000),
          maxLatenessMs: day,
        },
      }),
    )
    const paused = await addOnce(ok, { name: 'paused', maxLatenessMs: day })
    await ok((c) => c.schedules.pause({ params: { id: paused.schedule.id } }))
    await Bun.sleep(paused.scheduledAt + 1_000 - Date.now())
    expect(await occurrencesOf(ok, paused.schedule.id)).toEqual([])
    expect(await occurrencesOf(ok, added.id)).toEqual([])

    expect(
      await ok((c) => c.schedules.resume({ params: { id: paused.schedule.id } })),
    ).toMatchObject({
      status: 'ended',
    })
    await Bun.sleep(500)
    expect(await occurrencesOf(ok, paused.schedule.id)).toEqual([])
    expect(await ok((c) => c.runs.list())).toEqual([])
    expect(await ok((c) => c.sessions.list())).toEqual([])
    expect(docker.claudeArgs()).toEqual([])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('規則を変えると、変える前から数えて過ぎていた予定の時刻では Run が始まらない。名前だけの変更や、変えていない Schedule は、過ぎた時刻の分を処理する', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const add = (name: string) =>
      ok((c) =>
        c.schedules.add({
          payload: { name, prompt: 'p', rule: dailyAt(3 * 60_000), maxLatenessMs: day },
        }),
      )
    const untouched = await add('untouched')
    const changed = await add('changed')
    // 2 つとも 2 日前に登録したことにする
    withDb(h.home, (db) => db.query('update schedules set since = since - ?').run(2 * day))
    await ok((c) =>
      c.schedules.set({ params: { id: changed.id }, payload: { rule: dailyAt(60_000) } }),
    )

    const ran = await firstOccurrence(ok, untouched.id)
    expect(ran.outcome._tag).toBe('started')
    await Bun.sleep(300)
    expect(await occurrencesOf(ok, changed.id)).toEqual([])
    expect(await ok((c) => c.runs.list())).toHaveLength(1)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('同じ Schedule の前の Occurrence の Run がまだ動いているときに過ぎた予定の時刻は、見送り（previousRunning）として記録され、新しい順に並ぶ', async () => {
  const docker = fakeDocker()
  docker.script({ runs: [[{ wait: 'one' }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const added = await ok((c) =>
      c.schedules.add({
        payload: { name: 'busy', prompt: 'p', rule: dailyAt(3 * 60_000), maxLatenessMs: day },
      }),
    )
    withDb(h.home, (db) => db.query('update schedules set since = since - ?').run(2 * day))
    await ok((c) => c.schedules.set({ params: { id: added.id }, payload: { name: 'busy again' } }))
    const first = await firstOccurrence(ok, added.id)
    await until(() => docker.reached('one'), Boolean)
    expect(started(first).status).toEqual({ _tag: 'running' })

    // 規則を後の時刻に変えてから、登録を 2 日前に戻す。Run が動いている間に、もう 1 つ予定の時刻が過ぎたことになる
    await ok((c) =>
      c.schedules.set({ params: { id: added.id }, payload: { rule: dailyAt(60_000) } }),
    )
    withDb(h.home, (db) => db.query('update schedules set since = since - ?').run(2 * day))
    await ok((c) =>
      c.schedules.set({ params: { id: added.id }, payload: { name: 'busy once more' } }),
    )

    const [second, ...rest] = await until(
      () => occurrencesOf(ok, added.id),
      (o) => o.length === 2,
    )
    expect(rest).toEqual([first])
    expect(second!.scheduledAt).toBeGreaterThan(first.scheduledAt)
    expect(second!.outcome).toEqual({ _tag: 'skipped', reason: 'previousRunning' })
    expect(await ok((c) => c.runs.list())).toHaveLength(1)

    docker.release('one')
    expect((await finishedRun(ok, started(first).id)).status).toEqual({ _tag: 'succeeded' })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Occurrence の Run が動いている間に Session へ送った Message は、その Run に渡らず待ちになり、その Run が成功で終わった後の次の Run が処理する', async () => {
  const docker = fakeDocker()
  docker.script({
    runs: [[{ wait: 'one', reply: 'scheduled answer' }], [{ reply: 'follow-up answer' }]],
  })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const { schedule } = await addOnce(ok)
    await until(() => docker.reached('one'), Boolean)
    const occurrence = await firstOccurrence(ok, schedule.id)
    const { id: occurrenceRun, sessionId } = started(occurrence)

    const message = await ok(send('and one more thing', sessionId))
    expect(message.status).toEqual({ _tag: 'pending', scheduled: true })
    expect(docker.received().map((m) => m.uuid)).toEqual([occurrence.id])

    docker.release('one')
    const done = await answered(ok, message.id)
    if (done.status._tag !== 'answered') throw new Error('the message was not answered')
    expect(done.status.runId).not.toBe(occurrenceRun)
    expect(done.reply).toMatchObject({ text: 'follow-up answer', messageIds: [message.id] })
    expect(docker.received().map((m) => m.uuid)).toEqual([occurrence.id, message.id])

    const detail = await ok((c) => c.sessions.get({ params: { id: sessionId } }))
    expect(detail.runs.map((r) => r.id)).toEqual([done.status.runId, occurrenceRun])
    const [, first] = detail.runs
    expect(first!.status).toEqual({ _tag: 'succeeded' })
    expect(first!.replies).toEqual([
      expect.objectContaining({ text: 'scheduled answer', messageIds: [] }),
    ])
    expect(detail.runs[0]!.occurrence).toBeUndefined()
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('止めた Occurrence の Run は、自動でやり直されず、止める前に送った Message も自分からは始めない。次に Message を送ると、待っていた Message も一緒に処理される', async () => {
  const docker = fakeDocker()
  docker.script({ runs: [[{ hang: true }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const { schedule } = await addOnce(ok)
    await until(
      () => docker.received().length,
      (n) => n === 1,
    )
    const occurrence = await firstOccurrence(ok, schedule.id)
    const { id: runId, sessionId } = started(occurrence)
    const waiting = await ok(send('waits for the next run', sessionId))
    expect(waiting.status).toEqual({ _tag: 'pending', scheduled: true })

    const stopped = await ok((c) => c.runs.cancel({ params: { id: runId } }))
    expect(stopped.status).toEqual({ _tag: 'interrupted', by: 'user' })
    expect((await ok((c) => c.messages.get({ params: { id: waiting.id } }))).status).toEqual({
      _tag: 'pending',
      scheduled: false,
    })
    await Bun.sleep(1_000)
    expect(docker.claudeArgs()).toHaveLength(1)
    expect(await ok((c) => c.runs.list())).toHaveLength(1)

    const next = await ok(send('and now', sessionId))
    const [first, second] = await Promise.all([answered(ok, waiting.id), answered(ok, next.id)])
    expect(first.status).toMatchObject({ _tag: 'answered' })
    expect(second.status).toMatchObject({ _tag: 'answered' })
    expect(docker.received().map((m) => m.uuid)).toEqual([occurrence.id, waiting.id, next.id])
    expect(await occurrencesOf(ok, schedule.id)).toHaveLength(1)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Occurrence の Run を止めている最中に送った Message は、止め終わった後の次の Run が、止める前から待っていた Message と一緒に処理する', async () => {
  const docker = fakeDocker()
  docker.script({ ignoreInterrupt: true, runs: [[{ wait: 'one' }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const { schedule } = await addOnce(ok)
    await until(() => docker.reached('one'), Boolean)
    const { id: runId, sessionId } = started(await firstOccurrence(ok, schedule.id))
    const before = await ok(send('before the stop', sessionId))

    const stopping = ok((c) => c.runs.cancel({ params: { id: runId } }))
    await until(
      () => docker.interrupts().length,
      (n) => n === 1,
    )
    const during = await ok(send('during the stop', sessionId))
    expect(during.status).toEqual({ _tag: 'pending', scheduled: true })

    expect((await stopping).status).toEqual({ _tag: 'interrupted', by: 'user' })
    const [a, b] = await Promise.all([answered(ok, before.id), answered(ok, during.id)])
    if (a.status._tag !== 'answered' || b.status._tag !== 'answered')
      throw new Error('the messages were not answered')
    expect(a.status.runId).toBe(b.status.runId)
    expect(a.status.runId).not.toBe(runId)
    expect(docker.received().map((m) => m.text.slice(-15))).toEqual([
      'summarize the inbox'.slice(-15),
      'before the stop',
      'during the stop',
    ])
  } finally {
    await h.stop()
    docker.remove()
  }
}, 30_000)

test('Agent が途中で落ちた Occurrence の Run は失敗になり、自動でやり直されない', async () => {
  const docker = fakeDocker()
  docker.script({ runs: [[{ crash: 1 }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const { schedule } = await addOnce(ok)
    const occurrence = await firstOccurrence(ok, schedule.id)
    const run = await finishedRun(ok, started(occurrence).id)
    expect(run.status._tag).toBe('failed')
    expect(run.occurrence).toEqual({ id: occurrence.id, scheduleId: schedule.id })

    await Bun.sleep(1_000)
    expect(docker.claudeArgs()).toHaveLength(1)
    expect(await ok((c) => c.runs.list())).toHaveLength(1)
    expect(await occurrencesOf(ok, schedule.id)).toHaveLength(1)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('DB への書き込みが続けて失敗する Schedule の同じ失敗は 1 度だけログに出て、ほかの Schedule の処理は続く', async () => {
  const docker = fakeDocker()
  const h = await startHost('http://localhost:5173', docker.env, undefined, true)
  try {
    const { ok } = await clientOf(h)
    const refused = await addOnce(ok, { name: 'refused' })
    const fine = await addOnce(ok, { name: 'fine' })
    const poked = await addOnce(ok, { name: 'poked', inMs: hour })
    // この Schedule の Occurrence だけ、DB が書き込みを断る
    withDb(h.home, (db) =>
      db.run(
        `create trigger refuse after insert on occurrences when new.schedule_id = '${refused.schedule.id}' begin select raise(abort, 'the disk is full'); end`,
      ),
    )

    const ran = await firstOccurrence(ok, fine.schedule.id)
    expect(ran.outcome._tag).toBe('started')
    // 登録・変更・再開が掃引を起こすので、同じ失敗を何度も重ねる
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
