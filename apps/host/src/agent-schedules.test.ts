import { expect, test } from 'bun:test'

import { HostApi, type Schedule } from '@kurumi/host-api'
import { Effect, flow } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

import { fakeDocker, startHost } from './testing.ts'

type Client = HttpApiClient.ForApi<typeof HostApi>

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
  return async <A, E>(f: (c: Client) => Effect.Effect<A, E>) => {
    const r = await call(f)
    if (r._tag === 'Failure') throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`)
    return r.success
  }
}

type Ok = Awaited<ReturnType<typeof clientOf>>

const until = async <A>(read: () => Promise<A> | A, done: (a: A) => boolean) => {
  for (let i = 0; i < 100; i++) {
    const a = await read()
    if (done(a)) return a
    await Bun.sleep(100)
  }
  throw new Error('timed out')
}

type Docker = ReturnType<typeof fakeDocker>

/** Run の中の Agent の `curl`。Run の Credential Gateway を通り、コンテナの中と同じく、宛先は `kurumi.internal` の名前で書く */
const agentCurl = async (
  docker: Docker,
  runId: string,
  method: string,
  url: string,
  { body, headers = [] }: { body?: unknown; headers?: string[] } = {},
) => {
  const { proxy, ca } = docker.agentProxy(runId)
  const proc = Bun.spawn(
    [
      'curl',
      '-s',
      '--proxy',
      proxy,
      '--cacert',
      ca,
      '-X',
      method,
      ...[...headers, ...(body === undefined ? [] : ['content-type: application/json'])].flatMap(
        (h) => ['-H', h],
      ),
      ...(body === undefined ? [] : ['-d', JSON.stringify(body)]),
      '-w',
      '\n%{http_code}',
      url,
    ],
    { stdout: 'pipe', stderr: 'ignore' },
  )
  const out = await new Response(proc.stdout).text()
  const exit = await proc.exited
  const lines = out.split('\n')
  const status = Number(lines.pop())
  const text = lines.join('\n')
  return { exit, status, json: text === '' ? undefined : JSON.parse(text) }
}

const api = (docker: Docker, runId: string) => {
  const call = (method: string, path: string, options?: Parameters<typeof agentCurl>[4]) =>
    agentCurl(docker, runId, method, `https://kurumi.internal${path}`, options)
  return {
    call,
    list: () => call('GET', '/api/schedules'),
    get: (id: string) => call('GET', `/api/schedules/${id}`),
    add: (body: unknown, headers?: string[]) =>
      call('POST', '/api/schedules', { body, ...(headers ? { headers } : {}) }),
    set: (id: string, body: unknown) => call('PATCH', `/api/schedules/${id}`, { body }),
    pause: (id: string) => call('POST', `/api/schedules/${id}/pause`),
    resume: (id: string) => call('POST', `/api/schedules/${id}/resume`),
    remove: (id: string) => call('DELETE', `/api/schedules/${id}`),
  }
}

const inAYear = () => new Date(Date.now() + 365 * 24 * 3_600_000).toISOString()

const newSchedule = (name: string) => ({
  name,
  prompt: `${name} prompt`,
  rule: { kind: 'once', at: inAYear() } as const,
})

/** 動いている Message の Run を `hold` で止めておく。Run の Agent は、止まっている間だけ Credential Gateway を通れる */
const holdMessageRun = async (docker: Docker, ok: Ok) => {
  const message = await ok((c) => c.messages.send({ payload: { text: 'hello' } }))
  const delivered = await until(
    () => ok((c) => c.messages.get({ params: { id: message.id } })),
    (m) => m.status._tag === 'delivered',
  )
  await until(
    () => docker.reached('hold'),
    (reached) => reached,
  )
  if (delivered.status._tag !== 'delivered') throw new Error('unreachable')
  return delivered.status.runId
}

/** 数秒先の一度限りの Schedule が始めた Occurrence の Run を `hold` で止めておく */
const holdOccurrenceRun = async (docker: Docker, ok: Ok) => {
  const schedule = await ok((c) =>
    c.schedules.add({
      payload: {
        name: 'morning check',
        prompt: 'summarize the inbox',
        rule: { kind: 'once', at: new Date(Date.now() + 1_500).toISOString() },
      },
    }),
  )
  const occurrence = await until(
    async () => (await ok((c) => c.schedules.get({ params: { id: schedule.id } }))).occurrences[0],
    (o) => o?.outcome._tag === 'started',
  )
  await until(
    () => docker.reached('hold'),
    (reached) => reached,
  )
  if (occurrence?.outcome._tag !== 'started' || occurrence.outcome.run === undefined)
    throw new Error('the occurrence did not start a run')
  return { schedule, runId: occurrence.outcome.run.id }
}

const withHost = async (use: (docker: Docker, ok: Ok) => Promise<void>) => {
  const docker = fakeDocker()
  docker.script({ steps: [{ wait: 'hold' }] })
  const h = await startHost('http://localhost:5173', docker.env)
  try {
    await use(docker, await clientOf(h))
  } finally {
    docker.release('hold')
    await h.stop()
    docker.remove()
  }
}

const hostList = (ok: Ok) => ok((c) => c.schedules.list())

test('Message の Run の Agent は、kurumi.internal で Schedule を登録・変更・一時停止・再開・削除でき、結果は Host API の Schedule と同じに見える', () =>
  withHost(async (docker, ok) => {
    const runId = await holdMessageRun(docker, ok)
    const agent = api(docker, runId)

    expect((await agent.list()).json).toEqual([])
    const added = await agent.add(newSchedule('first'))
    expect(added.status).toBe(201)
    const schedule: Schedule = added.json
    expect(schedule).toMatchObject({ name: 'first', status: 'active' })
    expect(await hostList(ok)).toEqual([schedule])

    const cron = await agent.add({
      name: 'weekly',
      prompt: 'check the pull requests',
      rule: { kind: 'cron', expression: '0 9 * * 1', timeZone: 'Asia/Tokyo' },
      maxLatenessMs: 600_000,
    })
    expect(cron.status).toBe(201)
    expect(cron.json).toMatchObject({
      name: 'weekly',
      rule: { kind: 'cron', expression: '0 9 * * 1', timeZone: 'Asia/Tokyo' },
      maxLatenessMs: 600_000,
    })

    const set = await agent.set(schedule.id, { name: 'renamed', prompt: 'new prompt' })
    expect(set.status).toBe(200)
    const renamed = (await ok((c) => c.schedules.get({ params: { id: schedule.id } }))).schedule
    expect(renamed).toMatchObject({ name: 'renamed', prompt: 'new prompt' })
    expect(set.json).toEqual(renamed)
    expect((await agent.get(schedule.id)).json).toEqual({ schedule: renamed, occurrences: [] })

    const paused = await agent.pause(schedule.id)
    expect(paused.json).toMatchObject({ status: 'paused', next: [] })
    expect(paused.json).toEqual(
      (await ok((c) => c.schedules.get({ params: { id: schedule.id } }))).schedule,
    )
    const resumed = await agent.resume(schedule.id)
    expect(resumed.json).toMatchObject({ status: 'active' })
    expect(resumed.json).toEqual(
      (await ok((c) => c.schedules.get({ params: { id: schedule.id } }))).schedule,
    )

    const refused = await agent.add({
      name: 'past',
      prompt: 'x',
      rule: { kind: 'once', at: '2020-01-01T00:00:00Z' },
    })
    expect(refused.status).toBe(400)

    expect((await agent.remove(schedule.id)).status).toBe(204)
    expect((await agent.get(schedule.id)).status).toBe(404)
    expect((await agent.list()).json).toEqual(await hostList(ok))
    expect((await hostList(ok)).map((s) => s.name)).toEqual(['weekly'])
  }))

test('Agent が名札のヘッダーを自分で付けても、Credential Gateway が本物の名札で上書きし、Host は Run の権限で答える', () =>
  withHost(async (docker, ok) => {
    const runId = await holdMessageRun(docker, ok)
    const agent = api(docker, runId)

    const forged = ['x-kurumi-run: forged']
    expect((await agent.call('GET', '/api/schedules', { headers: forged })).status).toBe(200)
    expect((await agent.add(newSchedule('forged'), forged)).status).toBe(201)
    expect(
      (await agent.call('GET', '/api/schedules', { headers: ['X-Kurumi-Run: forged'] })).status,
    ).toBe(200)

    const events = (await ok((c) => c.runs.get({ params: { id: runId } }))).events
    expect(events.filter((e) => 'connection' in e && e.connection === 'kurumi.internal')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'sent', host: 'kurumi.internal', port: 443, status: 201 }),
      ]),
    )
    expect(JSON.stringify(events)).not.toMatch(/[0-9a-f]{64}/)
  }))

test('Occurrence の Run の Agent は Schedule の一覧と詳細を読め、登録・変更・一時停止・再開・削除は 403 で断られ、名札を偽っても変わらない', () =>
  withHost(async (docker, ok) => {
    const mine = await ok((c) => c.schedules.add({ payload: newSchedule('mine') }))
    const { schedule: source, runId } = await holdOccurrenceRun(docker, ok)
    const agent = api(docker, runId)
    const before = await hostList(ok)
    expect(before.map((s) => s.name).toSorted()).toEqual(['mine', 'morning check'])

    expect((await agent.list()).json).toEqual(before)
    const got = await agent.get(mine.id)
    expect(got.status).toBe(200)
    expect(got.json).toEqual(await ok((c) => c.schedules.get({ params: { id: mine.id } })))
    expect((await agent.get(source.id)).json.occurrences).toHaveLength(1)

    const forged = ['x-kurumi-run: forged']
    expect((await agent.call('GET', '/api/schedules', { headers: forged })).status).toBe(200)
    const writes = [
      agent.add(newSchedule('mine too'), forged),
      agent.set(mine.id, { name: 'taken' }),
      agent.pause(mine.id),
      agent.resume(mine.id),
      agent.remove(mine.id),
      agent.call('PUT', `/api/schedules/${mine.id}`, { body: {} }),
    ]
    expect((await Promise.all(writes)).map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403])
    expect(await hostList(ok)).toEqual(before)
  }))

test('Occurrence の Run の間に元の Schedule が消えても、その Run に許す操作は変わらない', () =>
  withHost(async (docker, ok) => {
    const mine = await ok((c) => c.schedules.add({ payload: newSchedule('mine') }))
    const { schedule: source, runId } = await holdOccurrenceRun(docker, ok)
    const agent = api(docker, runId)

    await ok((c) => c.schedules.remove({ params: { id: source.id } }))
    expect((await agent.get(source.id)).status).toBe(404)
    expect((await agent.list()).json).toEqual([mine])
    expect((await agent.add(newSchedule('after removal'))).status).toBe(403)
    expect((await agent.remove(mine.id)).status).toBe(403)
    expect(await hostList(ok)).toEqual([mine])
  }))

test('kurumi.internal からは、Connection・Session・Run・Message と Host の状態の操作に届かない', () =>
  withHost(async (docker, ok) => {
    const runId = await holdMessageRun(docker, ok)
    const agent = api(docker, runId)
    const connections = await ok((c) => c.connections.list())
    const sessions = await ok((c) => c.sessions.list())

    for (const [method, path, body] of [
      ['GET', '/api/connections'],
      ['POST', '/api/connections', { template: 'github', secret: 'github_pat_x' }],
      ['DELETE', '/api/connections/anthropic'],
      ['GET', '/api/actions'],
      ['GET', '/api/sessions'],
      [
        'DELETE',
        `/api/sessions/${(await ok((c) => c.runs.get({ params: { id: runId } }))).sessionId}`,
      ],
      ['GET', '/api/runs'],
      ['POST', `/api/runs/${runId}/cancel`],
      ['POST', '/api/messages', { text: 'x' }],
      ['GET', '/api/status'],
    ] as const)
      expect([method, path, (await agent.call(method, path, { body })).status]).toEqual([
        method,
        path,
        404,
      ])

    expect(await ok((c) => c.connections.list())).toEqual(connections)
    expect(await ok((c) => c.sessions.list())).toEqual(sessions)
    expect((await ok((c) => c.runs.get({ params: { id: runId } }))).status).toEqual({
      _tag: 'running',
    })
  }))

test('名札を付けない経路は、内部 API に届いても、名札が無いので 403 で断られる', () =>
  withHost(async (docker, ok) => {
    const runId = await holdMessageRun(docker, ok)
    const plain = await agentCurl(
      docker,
      runId,
      'POST',
      'http://kurumi.internal:443/api/schedules',
      { body: newSchedule('plain'), headers: ['x-kurumi-run: forged'] },
    )
    expect(plain.status).toBe(403)
    const unreserved = await agentCurl(docker, runId, 'GET', 'http://kurumi.internal/api/schedules')
    expect(unreserved.status).toBe(403)
    expect(await hostList(ok)).toEqual([])
  }))
