import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ScheduleNotFound, ScheduleRejected } from '@kurumi/host-api'
import { Effect } from 'effect'

import { type HostClient, hostClient } from './testing/client.ts'
import { fakeDocker, startHost } from './testing/harness.ts'

const newYork = 'America/New_York'

const startIn = async (timeZone: string, home?: string) => {
  const docker = fakeDocker()
  const h = await startHost('http://localhost:5173', { ...docker.env, TZ: timeZone }, home)
  return { docker, h, ...hostClient(h) }
}

const daily = { kind: 'cron', expression: '0 9 * * *' } as const
const hour = 3_600_000

test('Schedule を登録し、一覧と詳細で読み、変え、一時停止し、再開し、消せる。時刻帯と遅れの上限は省くと既定になる', async () => {
  const { docker, h, ok, failure } = await startIn(newYork)
  try {
    expect(await ok((c) => c.schedules.list({ query: {} }))).toEqual([])
    const before = Date.now()
    const added = await ok((c) =>
      c.schedules.add({
        payload: { name: 'morning', prompt: 'check the inbox', rule: daily },
      }),
    )
    expect(added).toMatchObject({
      name: 'morning',
      prompt: 'check the inbox',
      rule: { kind: 'cron', expression: '0 9 * * *', timeZone: newYork },
      maxLatenessMs: hour,
      status: 'active',
    })
    expect(added.createdAt).toBeGreaterThanOrEqual(before)
    expect(added.next).toHaveLength(3)
    expect(added.next[0]).toBeGreaterThan(before)
    expect(added.next).toEqual(added.next.toSorted((a, b) => a - b))
    expect(added.next[1]! - added.next[0]!).toBeGreaterThanOrEqual(23 * hour)

    expect(await ok((c) => c.schedules.list({ query: {} }))).toEqual([added])
    expect((await ok((c) => c.schedules.get({ params: { id: added.id } }))).schedule).toEqual(added)

    const renamed = await ok((c) =>
      c.schedules.set({
        params: { id: added.id },
        payload: {
          name: 'evening',
          prompt: 'summarize the day',
          maxLatenessMs: 5 * hour,
        },
      }),
    )
    expect(renamed).toMatchObject({
      name: 'evening',
      prompt: 'summarize the day',
      maxLatenessMs: 5 * hour,
      rule: added.rule,
      next: added.next,
    })

    const moved = await ok((c) =>
      c.schedules.set({
        params: { id: added.id },
        payload: {
          rule: {
            kind: 'cron',
            expression: '0 21 * * 1-5',
            timeZone: 'Asia/Tokyo',
          },
        },
      }),
    )
    expect(moved.rule).toEqual({
      kind: 'cron',
      expression: '0 21 * * 1-5',
      timeZone: 'Asia/Tokyo',
    })
    expect(moved.next).toHaveLength(3)
    expect(moved.next).not.toEqual(added.next)

    const paused = await ok((c) => c.schedules.pause({ params: { id: added.id } }))
    expect(paused).toMatchObject({ status: 'paused', next: [] })
    expect(await ok((c) => c.schedules.pause({ params: { id: added.id } }))).toEqual(paused)
    expect((await ok((c) => c.schedules.list({ query: {} })))[0]).toMatchObject({
      status: 'paused',
      next: [],
    })

    const resumed = await ok((c) => c.schedules.resume({ params: { id: added.id } }))
    expect(resumed).toMatchObject({ status: 'active', name: 'evening' })
    expect(resumed.next).toEqual(moved.next)
    expect(await ok((c) => c.schedules.resume({ params: { id: added.id } }))).toEqual(resumed)

    await ok((c) => c.schedules.remove({ params: { id: added.id } }))
    expect(await ok((c) => c.schedules.list({ query: {} }))).toEqual([])
    const calls: ((c: HostClient) => Effect.Effect<unknown, unknown>)[] = [
      (c: HostClient) => c.schedules.get({ params: { id: added.id } }),
      (c: HostClient) => c.schedules.set({ params: { id: added.id }, payload: { name: 'x' } }),
      (c: HostClient) => c.schedules.pause({ params: { id: added.id } }),
      (c: HostClient) => c.schedules.resume({ params: { id: added.id } }),
      (c: HostClient) => c.schedules.remove({ params: { id: added.id } }),
    ]
    for (const call of calls)
      expect(await failure(call)).toEqual(new ScheduleNotFound({ id: added.id }))
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('一度限りと Every の Schedule は、規則に応じた次の予定の時刻と既定の遅れの上限を返す', async () => {
  const { docker, h, ok } = await startIn(newYork)
  try {
    const at = new Date(Date.now() + 3 * hour).toISOString()
    const once = await ok((c) =>
      c.schedules.add({
        payload: { name: 'once', prompt: 'p', rule: { kind: 'once', at } },
      }),
    )
    expect(once).toMatchObject({
      rule: { kind: 'once', at },
      maxLatenessMs: 24 * hour,
      status: 'active',
      next: [Date.parse(at)],
    })

    const every = await ok((c) =>
      c.schedules.add({
        payload: {
          name: 'standup',
          prompt: 'p',
          rule: {
            kind: 'every',
            every: { weeks: 2 },
            at: '10:30',
            anchor: '2026-01-05',
            weekdays: [3, 1, 3],
          },
        },
      }),
    )
    expect(every).toMatchObject({
      rule: {
        kind: 'every',
        every: { weeks: 2 },
        at: '10:30',
        anchor: '2026-01-05',
        weekdays: [1, 3],
        timeZone: newYork,
      },
      maxLatenessMs: hour,
      status: 'active',
    })
    expect(every.next).toHaveLength(3)
    expect(every.next[1]! - every.next[0]!).toBeLessThanOrEqual(14 * 24 * hour)
    for (const t of every.next)
      expect(
        new Intl.DateTimeFormat('en', {
          timeZone: newYork,
          weekday: 'short',
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        }).format(t),
      ).toMatch(/^(Mon|Wed),? 10:30$/)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('不正な規則と遅れの上限は理由付きで断り、保存せず、変更の拒否は Schedule を変えない', async () => {
  const { docker, h, ok, failure } = await startIn(newYork)
  try {
    const every = { kind: 'every', at: '09:00', anchor: '2026-12-05' } as const
    const refused: readonly [
      string,
      Parameters<HostClient['schedules']['add']>[0]['payload']['rule'],
    ][] = [
      ['5 fields', { kind: 'cron', expression: '0 0 9 * * *' }],
      ['cannot both be set', { kind: 'cron', expression: '0 9 1 * 1' }],
      ['must divide 60', { kind: 'cron', expression: '*/7 * * * *' }],
      ['never occurs again', { kind: 'cron', expression: '0 0 30 2 *' }],
      ['unknown time zone', { kind: 'cron', expression: '0 9 * * *', timeZone: 'Mars/Base' }],
      ['needs an offset', { kind: 'once', at: '2030-01-01T09:00:00' }],
      ['in the past', { kind: 'once', at: '2020-01-01T09:00:00Z' }],
      ['exactly one of days and weeks', { ...every, every: { days: 2, weeks: 1 } }],
      ['from 1 to 366', { ...every, every: { days: 367 } }],
      ['a real date', { ...every, every: { days: 2 }, anchor: '2026-02-30' }],
      ['HH:MM', { ...every, every: { days: 2 }, at: '9:00' }],
      ['only apply to every N weeks', { ...every, every: { days: 2 }, weekdays: [1] }],
    ]
    for (const [reason, rule] of refused) {
      const e = await failure((c) => c.schedules.add({ payload: { name: 'n', prompt: 'p', rule } }))
      expect(e).toBeInstanceOf(ScheduleRejected)
      expect(e).toMatchObject({ message: expect.stringContaining(reason) })
    }
    const late = await failure((c) =>
      c.schedules.add({
        payload: { name: 'n', prompt: 'p', rule: daily, maxLatenessMs: 0 },
      }),
    )
    expect(late).toBeInstanceOf(ScheduleRejected)
    expect(await ok((c) => c.schedules.list({ query: {} }))).toEqual([])

    const added = await ok((c) =>
      c.schedules.add({ payload: { name: 'keep', prompt: 'p', rule: daily } }),
    )
    const rejected = await failure((c) =>
      c.schedules.set({
        params: { id: added.id },
        payload: {
          name: 'changed',
          rule: { kind: 'cron', expression: 'not a cron' },
        },
      }),
    )
    expect(rejected).toBeInstanceOf(ScheduleRejected)
    expect(await ok((c) => c.schedules.list({ query: {} }))).toEqual([added])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('知らない欄を付けた登録は 400 で断られ、保存されない', async () => {
  const { docker, h, ok } = await startIn(newYork)
  try {
    const response = await fetch(`${h.url}/api/schedules`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'n',
        prompt: 'p',
        rule: daily,
        timezone: 'Asia/Tokyo',
      }),
    })
    expect(response.status).toBe(400)
    expect(await ok((c) => c.schedules.list({ query: {} }))).toEqual([])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Schedule は kill -9 で止めた Host を同じ Kurumi Home で起こし直しても残り、終わりは Occurrence から導き、消すと Occurrence も消える', async () => {
  const first = await startIn(newYork)
  const { home } = first.h
  try {
    const kept = await first.ok((c) =>
      c.schedules.add({ payload: { name: 'kept', prompt: 'p', rule: daily } }),
    )
    const paused = await first.ok((c) =>
      c.schedules.add({
        payload: {
          name: 'paused',
          prompt: 'p',
          rule: daily,
          maxLatenessMs: hour,
        },
      }),
    )
    await first.ok((c) => c.schedules.pause({ params: { id: paused.id } }))
    const at = new Date(Date.now() + 5 * hour).toISOString()
    const once = await first.ok((c) =>
      c.schedules.add({
        payload: { name: 'once', prompt: 'p', rule: { kind: 'once', at } },
      }),
    )
    await first.h.kill()

    const again = await startIn(newYork, home)
    try {
      const listed = await again.ok((c) => c.schedules.list({ query: {} }))
      expect(listed.map((s) => s.id)).toEqual([once.id, paused.id, kept.id])
      expect(listed.find((s) => s.id === kept.id)).toEqual(
        expect.objectContaining({ ...kept, next: expect.any(Array) }),
      )
      expect(listed.find((s) => s.id === paused.id)).toMatchObject({
        status: 'paused',
        next: [],
        rule: paused.rule,
      })
      expect(listed.find((s) => s.id === once.id)).toMatchObject({
        status: 'active',
      })

      const db = new Database(join(home, 'kurumi.db'))
      try {
        db.query(
          "insert into occurrences (id, schedule_id, scheduled_at, recorded_at, skipped) values ('o1', ?, ?, ?, 'late')",
        ).run(once.id, Date.parse(at), Date.parse(at))
        expect(
          (await again.ok((c) => c.schedules.get({ params: { id: once.id } }))).schedule,
        ).toMatchObject({ status: 'ended', next: [] })
        await again.ok((c) => c.schedules.remove({ params: { id: once.id } }))
        expect(db.query('select count(*) as n from occurrences').get()).toEqual({ n: 0 })
      } finally {
        db.close()
      }
    } finally {
      await again.h.stop()
      again.docker.remove()
    }
  } finally {
    first.docker.remove()
  }
})

test('Host API の Schedule は属する Agent の名前を示し、登録で Agent を選べて、変更では Agent を渡せない', async () => {
  const { docker, h, ok, failure } = await startIn(newYork)
  try {
    await ok((c) => c.agents.create({ payload: { name: 'work' } }))
    const plain = await ok((c) =>
      c.schedules.add({ payload: { name: 'a', prompt: 'p', rule: daily } }),
    )
    const chosen = await ok((c) =>
      c.schedules.add({
        payload: { name: 'b', prompt: 'p', rule: daily, agent: 'work' },
      }),
    )
    expect([plain.agent, chosen.agent]).toEqual(['default', 'work'])
    const listed = await ok((c) => c.schedules.list({ query: { agent: 'work' } }))
    expect(listed.map((s) => s.name)).toEqual(['b'])
    expect(await failure((c) => c.schedules.list({ query: { agent: 'nobody' } }))).toMatchObject({
      _tag: 'AgentNotFound',
    })
    const rejected = await fetch(`${h.url}/api/schedules/${chosen.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${h.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ agent: 'default' }),
    })
    expect(rejected.status).toBe(400)
  } finally {
    await h.stop()
    docker.remove()
  }
})
