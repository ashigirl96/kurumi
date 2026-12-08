import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { HostApi, Message } from '@kurumi/host-api'
import { Effect, flow, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

import type { Script } from './fake-cli.ts'
import { completeLines, fakeDocker, startHost } from './testing.ts'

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
    failure: async <A, E>(f: (c: Client) => Effect.Effect<A, E>) => {
      const r = await call(f)
      if (r._tag === 'Success') throw new Error('expected a failure')
      return r.failure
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

const send = (text: string, sessionId?: string) => (c: Client) =>
  c.messages.send({ payload: { text, sessionId } })

const message = (ok: Ok, id: string) => ok((c) => c.messages.get({ params: { id } }))

const settled = (ok: Ok, id: string) =>
  until(
    () => message(ok, id),
    (m) => m.status._tag === 'answered' || m.status._tag === 'unanswered',
  )

const finishedRun = (ok: Ok, id: string) =>
  until(
    () => ok((c) => c.runs.get({ params: { id } })),
    (r) => r.status._tag !== 'running',
  )

const runIdOf = (m: Message) => {
  if (m.status._tag === 'pending') throw new Error('the message was not handed to a run')
  return m.status.runId
}

const stillWaiting = (p: Promise<unknown>) =>
  Promise.race([
    p.then(
      () => false,
      () => false,
    ),
    Bun.sleep(500).then(() => true),
  ])

const idleSession = async (ok: Ok) => {
  const first = await ok(send('hi'))
  await settled(ok, first.id)
  await finishedRun(ok, runIdOf(first))
  return first.sessionId
}

const transcriptOf = (home: string, sessionId: string) =>
  join(home, 'sessions', sessionId, 'projects', '-work', `${sessionId}.jsonl`)

const userRowUuids = (home: string, sessionId: string) =>
  completeLines(transcriptOf(home, sessionId))
    .map((line): { type: string; uuid: string } => JSON.parse(line))
    .filter((row) => row.type === 'user')
    .map((row) => row.uuid)

type Steps = NonNullable<Script['runs']>[number]

const runReadingBWithCQueued = async (
  docker: ReturnType<typeof fakeDocker>,
  ok: Ok,
  second: Steps,
  script: Omit<Script, 'runs' | 'steps'> = {},
) => {
  docker.script({ ...script, runs: [[{ wait: 'one', reply: 'one' }, ...second]] })
  const a = await ok(send('A'))
  await until(() => docker.reached('one'), Boolean)
  const b = await ok(send('B', a.sessionId))
  const c = await ok(send('C', a.sessionId))
  docker.release('one')
  await until(() => docker.reached('two'), Boolean)
  return { a, b, c, run: runIdOf(a) }
}

const closingRun = async (docker: ReturnType<typeof fakeDocker>, ok: Ok, script: Script = {}) => {
  docker.script({ ...script, runs: [[{ reply: 'one', after: 'closing' }]] })
  const a = await ok(send('A'))
  await settled(ok, a.id)
  await until(() => docker.reached('closing'), Boolean)
  return a
}

const cancel = (id: string) => (c: Client) => c.runs.cancel({ params: { id } })

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const pendingAfterKill = async (docker: ReturnType<typeof fakeDocker>) => {
  docker.script({ runs: [[{ hang: true }]] })
  const h = await docker.start()
  const { ok } = await clientOf(h)
  const a = await ok(send('A'))
  await until(
    () => docker.received().length,
    (n) => n === 1,
  )
  const b = await ok(send('B', a.sessionId))
  await h.kill()
  return { home: h.home, a, b }
}

test('Message は保存してから 202 で返り、Session の ID を省くと新しい Session ができる', async () => {
  const docker = fakeDocker()
  docker.hang()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const response = await fetch(`${h.url}/api/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    })
    expect(response.status).toBe(202)
    const accepted = Schema.decodeUnknownSync(Message)(await response.json())
    expect(accepted).toMatchObject({ text: 'hello', status: { _tag: 'delivered' } })
    expect(accepted.sessionId).toMatch(uuid)
    expect(await ok((c) => c.sessions.list())).toEqual([
      expect.objectContaining({ id: accepted.sessionId, createdAt: accepted.receivedAt }),
    ])
    expect(await message(ok, accepted.id)).toEqual(accepted)

    const second = await ok(send('another one'))
    expect(second.sessionId).not.toBe(accepted.sessionId)
    expect(await ok((c) => c.sessions.list())).toHaveLength(2)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Host を kill -9 で止めて起こし直しても、受け付けた Message は残る', async () => {
  const docker = fakeDocker()
  docker.script({ runs: [[{ hang: true }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    const b = await ok(send('B', a.sessionId))
    await h.kill()

    const again = await docker.start(h.home)
    try {
      const after = await clientOf(again)
      const detail = await after.ok((c) => c.sessions.get({ params: { id: a.sessionId } }))
      expect(detail.messages.map((m) => [m.id, m.text])).toEqual([
        [a.id, 'A'],
        [b.id, 'B'],
      ])
      expect(await message(after.ok, b.id)).toMatchObject({ text: 'B', sessionId: a.sessionId })
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(h.home, { recursive: true, force: true })
    docker.remove()
  }
})

test('存在しない Session と、削除中と古い Agent Sandbox の停止を確かめられない Session への Message は断られ、保存されない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const first = await ok(send('hi'))
    const sid = first.sessionId
    await settled(ok, first.id)
    await finishedRun(ok, runIdOf(first))

    const missing = crypto.randomUUID()
    expect(await failure(send('lost', missing))).toMatchObject({
      _tag: 'SessionNotFound',
      id: missing,
    })

    docker.leftover(sid)
    expect(await failure(send('stale', sid))).toMatchObject({
      _tag: 'SessionBusy',
      id: sid,
      reason: { _tag: 'staleSandbox' },
    })
    const detail = await ok((c) => c.sessions.get({ params: { id: sid } }))
    expect(detail.messages.map((m) => m.text)).toEqual(['hi'])

    docker.allowRemove()
    docker.holdPs()
    const removing = ok((c) => c.sessions.remove({ params: { id: sid } }))
    await until(docker.psHeld, Boolean)
    expect(await failure(send('removing', sid))).toMatchObject({
      _tag: 'SessionBusy',
      id: sid,
      reason: { _tag: 'removing' },
    })
    docker.holdPs(false)
    await removing
    expect(await ok((c) => c.sessions.list())).toEqual([])
    expect(docker.received().map((m) => m.text)).toEqual(['hi'])
  } finally {
    await h.stop()
    docker.remove()
  }
})

for (const target of ['新しい Session', '動いていない既存の Session'] as const) {
  test(`Message を保存した後で Run の記録に失敗しても、断らずに待ちとして受け付け、次に送る Message と一緒に処理される（${target}）`, async () => {
    const docker = fakeDocker()
    const h = await docker.start()
    try {
      const { ok } = await clientOf(h)
      const sid = target === '新しい Session' ? undefined : await idleSession(ok)
      const db = new Database(join(h.home, 'kurumi.db'))
      db.run(
        "create trigger runs_full before insert on runs begin select raise(abort, 'disk is full'); end",
      )
      const a = await ok(send('A', sid))
      expect(a.status).toEqual({ _tag: 'pending', scheduled: false })
      expect(await message(ok, a.id)).toEqual(a)
      const stored = await ok((c) => c.sessions.get({ params: { id: a.sessionId } }))
      expect(stored.session.runningRunId).toBeUndefined()
      expect(stored.messages.map((m) => m.text)).toEqual([...(sid ? ['hi'] : []), 'A'])

      db.run('drop trigger runs_full')
      db.close()
      const b = await ok(send('B', a.sessionId))
      await Promise.all([settled(ok, a.id), settled(ok, b.id)])
      expect(docker.received().map((m) => m.text)).toEqual([...(sid ? ['hi'] : []), 'A', 'B'])
    } finally {
      await h.stop()
      docker.remove()
    }
  })
}

test('古い Agent Sandbox の確認の間に同じ Session へ送った Message は、確認が済むまで待ち、断られずに処理される', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const sid = await idleSession(ok)
    docker.holdPs()
    const b = ok(send('B', sid))
    await until(docker.psHeld, Boolean)
    const c = ok(send('C', sid))
    docker.holdPs(false)
    const [acceptedB, acceptedC] = await Promise.all([b, c])
    await Promise.all([settled(ok, acceptedB.id), settled(ok, acceptedC.id)])
    expect(docker.received().map((m) => m.text)).toEqual(['hi', 'B', 'C'])
  } finally {
    docker.holdPs(false)
    await h.stop()
    docker.remove()
  }
})

test('Run が終わって次の Run のために古い Agent Sandbox を確かめている間に送った Message は、確認が済むまで待ち、断られずに処理される', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await closingRun(docker, ok)
    const b = await ok(send('B', a.sessionId))
    expect(b.status).toEqual({ _tag: 'pending', scheduled: true })
    docker.holdPs()
    docker.release('closing')
    await until(docker.psHeld, Boolean)
    const c = ok(send('C', a.sessionId))
    docker.holdPs(false)
    const acceptedC = await c
    await Promise.all([settled(ok, b.id), settled(ok, acceptedC.id)])
    expect(docker.received().map((m) => m.text)).toEqual(['A', 'B', 'C'])
  } finally {
    docker.holdPs(false)
    await h.stop()
    docker.remove()
  }
})

test('古い Agent Sandbox の確認が失敗すると、待っていた Message も、確認のきっかけの Message と同じく断られ、保存されない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await clientOf(h)
    const sid = await idleSession(ok)
    docker.failPs()
    docker.holdPs()
    const b = failure(send('B', sid))
    await until(docker.psHeld, Boolean)
    const c = failure(send('C', sid))
    expect(await stillWaiting(c)).toBe(true)
    docker.holdPs(false)
    for (const refused of await Promise.all([b, c]))
      expect(refused).toMatchObject({
        _tag: 'SessionBusy',
        id: sid,
        reason: { _tag: 'staleSandbox' },
      })

    docker.failPs(false)
    const detail = await ok((x) => x.sessions.get({ params: { id: sid } }))
    expect(detail.messages.map((m) => m.text)).toEqual(['hi'])
    const d = await ok(send('D', sid))
    await settled(ok, d.id)
    expect(docker.received().map((m) => m.text)).toEqual(['hi', 'D'])
  } finally {
    docker.holdPs(false)
    await h.stop()
    docker.remove()
  }
})

test('Reply は答えた Message と一緒に返り、Session の詳細は Message と Reply を受け付けた順で返し、Run は prompt を持たず自分の Reply を返す', async () => {
  const docker = fakeDocker()
  docker.script({ steps: [{ reply: 'pong' }] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const sent = await ok(send('ping'))
    const answered = await settled(ok, sent.id)
    expect(answered.status).toEqual({
      _tag: 'answered',
      runId: runIdOf(sent),
      replyId: expect.any(String),
    })
    const reply = answered.reply!
    expect(reply).toEqual({
      id: answered.status._tag === 'answered' ? answered.status.replyId : '',
      runId: runIdOf(sent),
      createdAt: expect.any(Number),
      ok: true,
      text: 'pong',
      messageIds: [sent.id],
    })

    const run = await finishedRun(ok, runIdOf(sent))
    expect(run.status).toEqual({ _tag: 'succeeded' })
    expect(run.replies).toEqual([reply])
    const body = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
      await (
        await fetch(`${h.url}/api/runs/${run.id}`, {
          headers: { authorization: `Bearer ${h.token}` },
        })
      ).json(),
    )
    expect(body).not.toHaveProperty('prompt')
    expect(body.status).toEqual({ _tag: 'succeeded' })

    const next = await ok(send('again', sent.sessionId))
    await settled(ok, next.id)
    const detail = await ok((c) => c.sessions.get({ params: { id: sent.sessionId } }))
    expect(detail.messages.map((m) => [m.text, m.status._tag, m.reply?.text])).toEqual([
      ['ping', 'answered', 'pong'],
      ['again', 'answered', 'pong'],
    ])
    expect(detail.replies.map((r) => r.messageIds)).toEqual([[sent.id], [next.id]])
    expect(detail.runs.map((r) => r.replies.length)).toEqual([1, 1])
  } finally {
    await h.stop()
    docker.remove()
  }
})

const answeredOnce = (docker: ReturnType<typeof fakeDocker>, ...ids: string[]) =>
  expect(docker.received().map((m) => m.uuid)).toEqual(ids)

test('Run が動いている Session に送った Message は、待ちにならずにその Run に渡って処理中になり、result の直前に渡しても、Agent は同じ Run の中で 1 度だけ受け取って答える', async () => {
  const docker = fakeDocker()
  docker.script({ steps: [{ wait: 'before', reply: 'one' }, { reply: 'two' }] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    await until(() => docker.reached('before'), Boolean)
    const b = await ok(send('B', a.sessionId))
    expect(b.status).toEqual({ _tag: 'delivered', runId: runIdOf(a) })
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'delivered', runId: runIdOf(a) })
    expect(await ok((x) => x.runs.list())).toHaveLength(1)

    docker.release('before')
    const [afterA, afterB] = await Promise.all([settled(ok, a.id), settled(ok, b.id)])
    expect(runIdOf(afterB)).toBe(runIdOf(a))
    expect(afterA.reply).toMatchObject({ text: 'one', messageIds: [a.id] })
    expect(afterB.reply).toMatchObject({ text: 'two', messageIds: [b.id] })
    const run = await finishedRun(ok, runIdOf(a))
    expect(run.status).toEqual({ _tag: 'succeeded' })
    expect(run.replies.map((r) => r.text)).toEqual(['one', 'two'])
    expect(docker.claudeArgs()).toHaveLength(1)
    answeredOnce(docker, a.id, b.id)
    expect(docker.received().map((m) => m.priority)).toEqual([undefined, 'next'])
    expect(userRowUuids(h.home, a.sessionId)).toEqual([a.id, b.id])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Agent が途中で渡された Message を前の Message と一緒に答えると、その Reply は両方の Message に結ばれ、両方が返事済みになる', async () => {
  const docker = fakeDocker()
  docker.script({ steps: [{ merge: true, reply: 'both' }] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    await until(
      () => docker.received().length,
      (n) => n === 1,
    )
    const b = await ok(send('B', a.sessionId))
    const [afterA, afterB] = await Promise.all([settled(ok, a.id), settled(ok, b.id)])
    for (const m of [afterA, afterB]) {
      expect(m.status).toEqual({ _tag: 'answered', runId: runIdOf(a), replyId: expect.any(String) })
      expect(m.reply).toMatchObject({ ok: true, text: 'both', messageIds: [a.id, b.id] })
    }
    expect(afterA.reply).toEqual(afterB.reply)
    const run = await finishedRun(ok, runIdOf(a))
    expect(run.status).toEqual({ _tag: 'succeeded' })
    expect(run.replies).toEqual([afterA.reply!])
    const detail = await ok((x) => x.sessions.get({ params: { id: a.sessionId } }))
    expect(detail.replies).toEqual([afterA.reply!])
    expect(docker.claudeArgs()).toHaveLength(1)
    answeredOnce(docker, a.id, b.id)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('result の直後でも、渡した Message に返事の無いものが残る間は入力を締め切らず、そのとき送った Message も同じ Run が 1 度だけ受け取って答える', async () => {
  const docker = fakeDocker()
  docker.script({
    steps: [{ wait: 'one', reply: 'one', after: 'two' }, { reply: 'b' }, { reply: 'c' }],
  })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    await until(() => docker.reached('one'), Boolean)
    const b = await ok(send('B', a.sessionId))
    docker.release('one')
    await settled(ok, a.id)
    await until(() => docker.reached('two'), Boolean)
    const c = await ok(send('C', a.sessionId))
    expect(c.status).toEqual({ _tag: 'delivered', runId: runIdOf(a) })

    docker.release('two')
    const [afterB, afterC] = await Promise.all([settled(ok, b.id), settled(ok, c.id)])
    expect(runIdOf(afterB)).toBe(runIdOf(a))
    expect(runIdOf(afterC)).toBe(runIdOf(a))
    expect((await finishedRun(ok, runIdOf(a))).replies.map((r) => r.text)).toEqual([
      'one',
      'b',
      'c',
    ])
    expect(docker.claudeArgs()).toHaveLength(1)
    answeredOnce(docker, a.id, b.id, c.id)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('入力を締め切った直後に受け付けた Message は待ちになり、Agent に渡らず、その Run が終わった後の次の Run が 1 度だけ渡して答える', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await closingRun(docker, ok)
    const b = await ok(send('B', a.sessionId))
    expect(b.status).toEqual({ _tag: 'pending', scheduled: true })
    answeredOnce(docker, a.id)

    docker.release('closing')
    const afterB = await settled(ok, b.id)
    expect(runIdOf(afterB)).not.toBe(runIdOf(a))
    expect(afterB.reply).toMatchObject({ messageIds: [b.id] })
    expect((await finishedRun(ok, runIdOf(a))).status).toEqual({ _tag: 'succeeded' })
    expect((await finishedRun(ok, runIdOf(afterB))).status).toEqual({ _tag: 'succeeded' })
    expect(docker.claudeArgs()).toHaveLength(2)
    answeredOnce(docker, a.id, b.id)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('CLI が終わった直後で Run がまだ片付いていない間に受け付けた Message は待ちになり、次の Run が 1 度だけ渡して答える', async () => {
  const docker = fakeDocker()
  docker.script({ steps: [{ reply: 'one' }] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    docker.holdRemove()
    const a = await ok(send('A'))
    await until(docker.removeHeld, Boolean)
    expect((await ok((x) => x.runs.get({ params: { id: runIdOf(a) } }))).status._tag).toBe(
      'running',
    )
    const b = await ok(send('B', a.sessionId))
    expect(b.status).toEqual({ _tag: 'pending', scheduled: true })

    docker.holdRemove(false)
    const afterB = await settled(ok, b.id)
    expect(runIdOf(afterB)).not.toBe(runIdOf(a))
    expect((await finishedRun(ok, runIdOf(a))).status).toEqual({ _tag: 'succeeded' })
    expect(docker.claudeArgs()).toHaveLength(2)
    answeredOnce(docker, a.id, b.id)
  } finally {
    docker.holdRemove(false)
    await h.stop()
    docker.remove()
  }
})

const crashedRunBeingRemoved = async (docker: ReturnType<typeof fakeDocker>, ok: Ok) => {
  docker.script({ runs: [[{ crash: 1 }]] })
  docker.holdRemove()
  const a = await ok(send('A'))
  await until(docker.removeHeld, Boolean)
  return a
}

test('締め切る前に CLI が落ちた後、Run が片付く前に受け付けた Message は、Agent に渡らずに待ちになり、その Run が終わった後に自動で始まる次の Run が 1 度だけ渡して答える', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await crashedRunBeingRemoved(docker, ok)
    const b = await ok(send('B', a.sessionId))
    expect(b.status).toEqual({ _tag: 'pending', scheduled: true })
    docker.holdRemove(false)

    const afterB = await settled(ok, b.id)
    expect(afterB.status._tag).toBe('answered')
    expect(runIdOf(afterB)).not.toBe(runIdOf(a))
    expect((await finishedRun(ok, runIdOf(a))).status._tag).toBe('failed')
    expect((await message(ok, a.id)).status).toEqual({ _tag: 'unanswered', runId: runIdOf(a) })
    expect(docker.claudeArgs()).toHaveLength(2)
    answeredOnce(docker, a.id, b.id)
  } finally {
    docker.holdRemove(false)
    await h.stop()
    docker.remove()
  }
})

const slowToReconcile = (home: string, sessionId: string) =>
  appendFileSync(
    transcriptOf(home, sessionId),
    Array.from(
      { length: 100_000 },
      (_, i) =>
        `${JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text: `filler ${i}` }] } })}\n`,
    ).join(''),
  )

test('落ちた Run が会話記録を照合している間に受け付けた Message も、返事なしにならず、その Run が終わった後の次の Run が 1 度だけ渡して答える', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await crashedRunBeingRemoved(docker, ok)
    slowToReconcile(h.home, a.sessionId)
    docker.holdRemove(false)
    const crashed = () => ok((x) => x.runs.get({ params: { id: runIdOf(a) } }))
    const sent: Message[] = []
    while ((await crashed()).status._tag === 'running')
      sent.push(await ok(send(`B${sent.length}`, a.sessionId)))
    const afterCrash = await Promise.all(sent.map((m) => message(ok, m.id)))
    expect(afterCrash.map((m) => m.status._tag)).not.toContain('unanswered')

    for (const m of await Promise.all(sent.map(({ id }) => settled(ok, id)))) {
      expect(m.status._tag).toBe('answered')
      expect(runIdOf(m)).not.toBe(runIdOf(a))
    }
    expect((await crashed()).status._tag).toBe('failed')
    answeredOnce(docker, a.id, ...sent.map((m) => m.id))
  } finally {
    docker.holdRemove(false)
    await h.stop()
    docker.remove()
  }
}, 30_000)

test('通常の終わり方では、Host は close() を呼ばずに入力を終え、CLI は自分で終わる', async () => {
  const docker = fakeDocker()
  docker.script({ lingerMs: 2500, steps: [{ wait: 'one', reply: 'one' }, { reply: 'two' }] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    await until(() => docker.reached('one'), Boolean)
    const b = await ok(send('B', a.sessionId))
    docker.release('one')
    await Promise.all([settled(ok, a.id), settled(ok, b.id)])
    expect((await finishedRun(ok, runIdOf(a))).status).toEqual({ _tag: 'succeeded' })
    expect(docker.terminated()).toBe(false)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Run の途中で渡した Message も、Host を kill -9 で止めて起こし直すと、読まれたものは返事なしに、読まれていないものは待ちになり、Run は始まらない', async () => {
  const docker = fakeDocker()
  const first = await docker.start()
  let second: Awaited<ReturnType<typeof docker.start>> | undefined
  try {
    const { a, b, c, run } = await runReadingBWithCQueued(docker, (await clientOf(first)).ok, [
      { wait: 'two' },
    ])
    await first.kill()

    second = await docker.start(first.home)
    const { ok } = await clientOf(second)
    expect((await message(ok, a.id)).status._tag).toBe('answered')
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'unanswered', runId: run })
    expect((await message(ok, c.id)).status).toEqual({ _tag: 'pending', scheduled: false })
    await Bun.sleep(1000)
    expect(docker.claudeArgs()).toHaveLength(1)
  } finally {
    await second?.stop()
    rmSync(first.home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Host を起こし直したとき、待ちの Message が残っていても Run は始まらず、次に Message を送ると残りも古い順に処理される', async () => {
  const docker = fakeDocker()
  const { home, a, b } = await pendingAfterKill(docker)
  const again = await docker.start(home)
  try {
    const { ok } = await clientOf(again)
    await Bun.sleep(1500)
    expect(docker.claudeArgs()).toHaveLength(1)
    expect((await message(ok, a.id)).status).toEqual({ _tag: 'unanswered', runId: runIdOf(a) })
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'pending', scheduled: false })

    docker.script({})
    const c = await ok(send('C', a.sessionId))
    expect(c.status._tag).toBe('delivered')
    const [afterB, afterC] = await Promise.all([settled(ok, b.id), settled(ok, c.id)])
    expect(runIdOf(afterB)).toBe(runIdOf(c))
    expect(runIdOf(afterC)).toBe(runIdOf(c))
    // B は前の Run の CLI の列にいただけで、会話記録には書かれていない
    expect(docker.received().map((m) => m.text)).toEqual(['A', 'B', 'B', 'C'])
    expect(userRowUuids(home, a.sessionId)).toEqual([a.id, b.id, c.id])
    const run = await finishedRun(ok, runIdOf(c))
    expect(run.status).toEqual({ _tag: 'succeeded' })
    expect(run.replies.map((r) => r.messageIds)).toEqual([[b.id], [c.id]])
  } finally {
    await again.stop()
    docker.remove()
  }
})

test('Host を止めるとき、待ちの Message のために次の Run を始めず、起こし直した後も待ちのまま残る', async () => {
  const docker = fakeDocker()
  docker.script({ runs: [[{ hang: true }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    await until(
      () => docker.received().length,
      (n) => n === 1,
    )
    const b = await ok(send('B', a.sessionId))
    await h.terminate()
    expect(docker.claudeArgs()).toHaveLength(1)

    const again = await docker.start(h.home)
    try {
      const after = await clientOf(again)
      expect((await message(after.ok, a.id)).status).toEqual({
        _tag: 'unanswered',
        runId: runIdOf(a),
      })
      expect((await message(after.ok, b.id)).status).toEqual({ _tag: 'pending', scheduled: false })
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(h.home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Run の途中で Host を SIGINT で止めると、Run は Host が中断したことになり、読まれた Message は返事なしに、読まれていない Message は待ちに残り、起こし直しても Run は始まらない', async () => {
  const docker = fakeDocker()
  const first = await docker.start()
  let second: Awaited<ReturnType<typeof docker.start>> | undefined
  try {
    const { a, b, c, run } = await runReadingBWithCQueued(docker, (await clientOf(first)).ok, [
      { wait: 'two' },
      {},
    ])
    const runs = docker.claudeArgs().length
    await first.terminate()

    second = await docker.start(first.home)
    const { ok } = await clientOf(second)
    expect((await ok((x) => x.runs.get({ params: { id: run } }))).status).toEqual({
      _tag: 'interrupted',
      by: 'host',
    })
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'unanswered', runId: run })
    expect((await message(ok, c.id)).status).toEqual({ _tag: 'pending', scheduled: false })
    await Bun.sleep(1000)
    expect(docker.claudeArgs()).toHaveLength(runs)

    docker.script({})
    const d = await ok(send('D', a.sessionId))
    await Promise.all([settled(ok, c.id), settled(ok, d.id)])
    expect(userRowUuids(first.home, a.sessionId)).toEqual([a.id, b.id, c.id, d.id])
  } finally {
    await second?.stop()
    rmSync(first.home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Reply の直後に Host を kill -9 で止めても、Reply があるのに待ちの Message も、Reply の無い返事済みの Message も残らない', async () => {
  const docker = fakeDocker()
  const { home, a, b } = await pendingAfterKill(docker)
  const again = await docker.start(home)
  let killed = false
  try {
    const { ok } = await clientOf(again)
    docker.script({ runs: [[], [{ reply: 'one' }, { wait: 'second', reply: 'two' }]] })
    const c = await ok(send('C', a.sessionId))
    await settled(ok, b.id)
    await until(() => docker.reached('second'), Boolean)
    await again.kill()
    killed = true

    const last = await docker.start(home)
    try {
      const after = await clientOf(last)
      const detail = await after.ok((x) => x.sessions.get({ params: { id: a.sessionId } }))
      const answered = detail.messages.filter((m) => m.status._tag === 'answered')
      expect(answered.map((m) => m.id)).toEqual([b.id])
      expect(detail.replies).toEqual([expect.objectContaining({ text: 'one', messageIds: [b.id] })])
      for (const m of answered) expect(m.reply).toEqual(detail.replies[0])
      expect(detail.messages.filter((m) => m.status._tag === 'pending')).toEqual([])
      expect((await message(after.ok, c.id)).status._tag).toBe('unanswered')
      expect((await message(after.ok, a.id)).status._tag).toBe('unanswered')
    } finally {
      await last.stop()
    }
  } finally {
    if (!killed) await again.stop()
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('error の Reply があっても、Run は渡した Message のすべてに Reply が付くと入力を閉じて成功で終わる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    docker.script({ steps: [{ error: 'error_max_turns', reply: 'turn limit' }] })
    const limited = await settled(ok, (await ok(send('one'))).id)
    expect(limited.reply).toMatchObject({ ok: false, error: 'error_max_turns', text: 'turn limit' })
    expect((await finishedRun(ok, runIdOf(limited))).status).toEqual({ _tag: 'succeeded' })

    docker.script({ steps: [{ apiError: 'model_error', reply: 'API Error: 500' }] })
    const failed = await settled(ok, (await ok(send('two'))).id)
    expect(failed.reply).toMatchObject({ ok: false, error: 'model_error', text: 'API Error: 500' })
    expect((await finishedRun(ok, runIdOf(failed))).status).toEqual({ _tag: 'succeeded' })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('止められた Run と落ちた Run の、Reply の無い Message は返事なしになり、次の Run に渡らない', async () => {
  const docker = fakeDocker()
  docker.script({ runs: [[{ hang: true }], [{ crash: 1 }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const stopped = await ok(send('stopped'))
    await until(
      () => docker.received().length,
      (n) => n === 1,
    )
    await ok((c) => c.runs.cancel({ params: { id: runIdOf(stopped) } }))
    expect((await message(ok, stopped.id)).status).toEqual({
      _tag: 'unanswered',
      runId: runIdOf(stopped),
    })

    const crashed = await ok(send('crashed', stopped.sessionId))
    expect((await settled(ok, crashed.id)).status).toEqual({
      _tag: 'unanswered',
      runId: runIdOf(crashed),
    })
    expect((await finishedRun(ok, runIdOf(crashed))).status._tag).toBe('failed')

    const next = await ok(send('next', stopped.sessionId))
    expect((await settled(ok, next.id)).status._tag).toBe('answered')
    expect(docker.received().map((m) => m.text)).toEqual(['stopped', 'crashed', 'next'])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('POST /runs は無い', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const response = await fetch(`${h.url}/api/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi' }),
    })
    expect(response.status).toBe(404)
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('動いている Run を止めると、読まれていない Message は待ちに戻り、読まれた Message は返事なしになる。止めた後に Run は始まらず、取り消しの後に会話記録は変わらず、次に Message を送ると待ちの Message も古い順に処理される', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const { a, b, c, run } = await runReadingBWithCQueued(docker, ok, [{ wait: 'two' }])
    const before = readFileSync(transcriptOf(h.home, a.sessionId), 'utf8')

    const stopped = await ok(cancel(run))
    expect(stopped.status).toEqual({ _tag: 'interrupted', by: 'user' })
    expect(stopped.replies).toEqual([expect.objectContaining({ text: 'one', messageIds: [a.id] })])
    expect(docker.interrupts()).toEqual([{ cancelQueued: true }])
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'unanswered', runId: run })
    expect((await message(ok, c.id)).status).toEqual({ _tag: 'pending', scheduled: false })
    expect(readFileSync(transcriptOf(h.home, a.sessionId), 'utf8')).toBe(before)

    await Bun.sleep(1000)
    expect(docker.claudeArgs()).toHaveLength(1)
    expect(await ok((x) => x.runs.list())).toHaveLength(1)

    const d = await ok(send('D', a.sessionId))
    const [afterC, afterD] = await Promise.all([settled(ok, c.id), settled(ok, d.id)])
    expect(runIdOf(afterC)).toBe(runIdOf(afterD))
    expect(runIdOf(afterC)).not.toBe(run)
    expect(afterC.reply?.messageIds).toEqual([c.id])
    expect(afterD.reply?.messageIds).toEqual([d.id])
    expect(docker.received().map((m) => m.text)).toEqual(['A', 'B', 'C', 'C', 'D'])
    expect(userRowUuids(h.home, a.sessionId)).toEqual([a.id, b.id, c.id, d.id])
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'unanswered', runId: run })
  } finally {
    await h.stop()
    docker.remove()
  }
})

for (const cli of [
  { name: '入力が閉じても列を読まない CLI', readQueueOnClose: false, c: 'pending' },
  { name: '入力が閉じると列を読む CLI', readQueueOnClose: true, c: 'unanswered' },
] as const) {
  test(`init の能力に interrupt_cancel_queued_v1 が無い CLI は、interrupt を送らず close() で止め、会話記録の照合で、読まれていない Message を待ちに、読まれた Message を返事なしに分ける（${cli.name}）`, async () => {
    const docker = fakeDocker()
    const h = await docker.start()
    try {
      const { ok } = await clientOf(h)
      const { a, b, c, run } = await runReadingBWithCQueued(docker, ok, [{ wait: 'two' }, {}], {
        capabilities: [],
        readQueueOnClose: cli.readQueueOnClose,
      })

      expect((await ok(cancel(run))).status).toEqual({ _tag: 'interrupted', by: 'user' })
      expect(docker.interrupts()).toEqual([])
      expect((await message(ok, b.id)).status).toEqual({ _tag: 'unanswered', runId: run })
      expect((await message(ok, c.id)).status._tag).toBe(cli.c)
      expect(userRowUuids(h.home, a.sessionId)).toEqual(
        cli.readQueueOnClose ? [a.id, b.id, c.id] : [a.id, b.id],
      )

      await Bun.sleep(1000)
      expect(docker.claudeArgs()).toHaveLength(1)
      const d = await ok(send('D', a.sessionId))
      await settled(ok, d.id)
      const texts = docker.received().map((m) => m.text)
      expect(texts.filter((t) => t === 'B')).toHaveLength(1)
      expect(texts.filter((t) => t === 'C')).toHaveLength(cli.readQueueOnClose ? 1 : 2)
    } finally {
      await h.stop()
      docker.remove()
    }
  })
}

test('Message を読んでも会話記録に書かずに止まった Run を止めると、その Message は待ちに戻り、次の Message と一緒に処理される', async () => {
  const docker = fakeDocker()
  docker.script({ runs: [[{ unrecorded: true, hang: true }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    await until(
      () => docker.received().length,
      (n) => n === 1,
    )
    await ok(cancel(runIdOf(a)))
    expect(docker.interrupts()).toEqual([{ cancelQueued: true }])
    expect((await message(ok, a.id)).status).toEqual({ _tag: 'pending', scheduled: false })
    await Bun.sleep(1000)
    expect(docker.claudeArgs()).toHaveLength(1)

    const b = await ok(send('B', a.sessionId))
    const [afterA, afterB] = await Promise.all([settled(ok, a.id), settled(ok, b.id)])
    expect(runIdOf(afterA)).toBe(runIdOf(afterB))
    expect(runIdOf(afterA)).not.toBe(runIdOf(a))
    expect(docker.received().map((m) => m.text)).toEqual(['A', 'A', 'B'])
    expect(userRowUuids(h.home, a.sessionId)).toEqual([a.id, b.id])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('CLI が interrupt に答えないと、決めた時間の後に close() で止め、止めている最中に受け付けた Message は、止め終わった後の次の Run が処理する', async () => {
  const docker = fakeDocker()
  docker.script({ ignoreInterrupt: true, runs: [[{ wait: 'one' }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    await until(() => docker.reached('one'), Boolean)
    const b = await ok(send('B', a.sessionId))
    expect(b.status).toEqual({ _tag: 'delivered', runId: runIdOf(a) })

    const stopping = ok(cancel(runIdOf(a)))
    await until(
      () => docker.interrupts().length,
      (n) => n === 1,
    )
    const c = await ok(send('C', a.sessionId))
    expect(c.status).toEqual({ _tag: 'pending', scheduled: true })
    expect(await stillWaiting(stopping)).toBe(true)
    expect(docker.claudeArgs()).toHaveLength(1)

    expect((await stopping).status).toEqual({ _tag: 'interrupted', by: 'user' })
    const [afterB, afterC] = await Promise.all([settled(ok, b.id), settled(ok, c.id)])
    expect(runIdOf(afterB)).toBe(runIdOf(afterC))
    expect(runIdOf(afterB)).not.toBe(runIdOf(a))
    expect((await message(ok, a.id)).status).toEqual({ _tag: 'unanswered', runId: runIdOf(a) })
    // B は止めた Run の CLI の列にいただけで、読まれていないので次の Run が処理する
    expect(docker.received().map((m) => m.text)).toEqual(['A', 'B', 'B', 'C'])
    expect(userRowUuids(h.home, a.sessionId)).toEqual([a.id, b.id, c.id])
  } finally {
    await h.stop()
    docker.remove()
  }
}, 30_000)

test('止めている最中に Message を受け付けてから同じ Run をもう一度止めても、その Message は止め終わった後の次の Run が処理する', async () => {
  const docker = fakeDocker()
  docker.script({ ignoreInterrupt: true, runs: [[{ wait: 'one' }]] })
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const a = await ok(send('A'))
    await until(() => docker.reached('one'), Boolean)

    const first = ok(cancel(runIdOf(a)))
    await until(
      () => docker.interrupts().length,
      (n) => n === 1,
    )
    const c = await ok(send('C', a.sessionId))
    expect(c.status).toEqual({ _tag: 'pending', scheduled: true })
    const second = ok(cancel(runIdOf(a)))

    expect((await first).status).toEqual({ _tag: 'interrupted', by: 'user' })
    await second
    const afterC = await settled(ok, c.id)
    expect(runIdOf(afterC)).not.toBe(runIdOf(a))
  } finally {
    await h.stop()
    docker.remove()
  }
}, 30_000)

test('Agent が途中で落ちた Run は失敗になり、読まれていない Message は待ちに、読まれた Message は返事なしになる。Run は自動で始まらず、次の Run が待ちの Message を処理する', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const { a, b, c, run } = await runReadingBWithCQueued(docker, ok, [{ wait: 'two', crash: 1 }])
    docker.release('two')

    expect((await finishedRun(ok, run)).status._tag).toBe('failed')
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'unanswered', runId: run })
    expect((await message(ok, c.id)).status).toEqual({ _tag: 'pending', scheduled: false })
    await Bun.sleep(1000)
    expect(docker.claudeArgs()).toHaveLength(1)

    const d = await ok(send('D', a.sessionId))
    const [afterC, afterD] = await Promise.all([settled(ok, c.id), settled(ok, d.id)])
    expect(runIdOf(afterC)).toBe(runIdOf(afterD))
    expect(userRowUuids(h.home, a.sessionId)).toEqual([a.id, b.id, c.id, d.id])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Run のコンテナを消せたと確かめられないときは、CLI が終わったと言えないので、読まれていないはずの Message も返事なしになる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const { a, b, c, run } = await runReadingBWithCQueued(docker, ok, [{ wait: 'two' }], {
      capabilities: [],
    })
    docker.failRemove()
    expect((await ok(cancel(run))).status).toEqual({ _tag: 'interrupted', by: 'user' })
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'unanswered', runId: run })
    expect((await message(ok, c.id)).status).toEqual({ _tag: 'unanswered', runId: run })

    docker.failRemove(false)
    const d = await ok(send('D', a.sessionId))
    await settled(ok, d.id)
    expect(docker.received().map((m) => m.text)).toEqual(['A', 'B', 'C', 'D'])
  } finally {
    await h.stop()
    docker.remove()
  }
})

for (const corrupt of [false, true]) {
  test(`書いている途中で落ちた CLI の Message は、会話記録の最後の行が${corrupt ? '書きかけなら、読まれたかどうか確かめられず返事なしになり、渡し直されない' : '無事なら、読まれていないと確かめられて待ちに戻り、次の Message と一緒に処理される'}`, async () => {
    const docker = fakeDocker()
    docker.script({
      runs: [[{ unrecorded: true, ...(corrupt ? { corrupt: true } : {}), crash: 1 }]],
    })
    const h = await docker.start()
    try {
      const { ok } = await clientOf(h)
      const a = await ok(send('A'))
      expect((await finishedRun(ok, runIdOf(a))).status._tag).toBe('failed')
      expect((await message(ok, a.id)).status).toEqual(
        corrupt ? { _tag: 'unanswered', runId: runIdOf(a) } : { _tag: 'pending', scheduled: false },
      )

      const b = await ok(send('B', a.sessionId))
      await settled(ok, b.id)
      expect(docker.received().map((m) => m.text)).toEqual(corrupt ? ['A', 'B'] : ['A', 'A', 'B'])
    } finally {
      await h.stop()
      docker.remove()
    }
  })
}

test('準備で止まって CLI を起こしていない Run の Message は、会話記録を見るまでもなく待ちに戻る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await clientOf(h)
    const sid = await idleSession(ok)
    rmSync(transcriptOf(h.home, sid))
    const b = await ok(send('B', sid))
    const failed = await finishedRun(ok, runIdOf(b))
    expect(failed.status).toMatchObject({ _tag: 'failed' })
    expect(JSON.stringify(failed.status)).toContain('transcript is lost')
    expect((await message(ok, b.id)).status).toEqual({ _tag: 'pending', scheduled: false })
    expect(docker.claudeArgs()).toHaveLength(1)
  } finally {
    await h.stop()
    docker.remove()
  }
})

for (const restart of ['plain', 'lateWrite', 'removalFails'] as const) {
  const title = {
    plain: '',
    lateWrite: '。残ったコンテナを消すまで待ってから照合する',
    removalFails: '。残ったコンテナを消せなければ、照合せず全部返事なしにする',
  }[restart]
  test(`Host を Run の途中で kill -9 で止めて起こし直すと、読まれていない Message は待ちに、読まれた Message は返事なしになり、Run は始まらない${title}`, async () => {
    const docker = fakeDocker()
    docker.script({ runs: [[{ hang: true }], [{ hang: true }]] })
    const first = await docker.start()
    let last: Awaited<ReturnType<typeof docker.start>> | undefined
    try {
      const a = await (await clientOf(first)).ok(send('A'))
      await until(
        () => docker.received().length,
        (n) => n === 1,
      )
      const b = await (await clientOf(first)).ok(send('B', a.sessionId))
      await first.kill()

      const second = await docker.start(first.home)
      const c = await (await clientOf(second)).ok(send('C', a.sessionId))
      await until(
        () => userRowUuids(first.home, a.sessionId),
        (uuids) => uuids.includes(b.id),
      )
      await second.kill()
      expect(docker.claudeArgs()).toHaveLength(2)

      if (restart === 'lateWrite') {
        docker.holdPs()
        const starting = docker.start(first.home)
        await until(docker.psHeld, Boolean)
        appendFileSync(
          transcriptOf(first.home, a.sessionId),
          `${JSON.stringify({ type: 'user', uuid: c.id })}\n`,
        )
        docker.holdPs(false)
        last = await starting
      } else {
        docker.failPs(restart === 'removalFails')
        last = await docker.start(first.home)
        docker.failPs(false)
      }
      const { ok } = await clientOf(last)
      await Bun.sleep(1000)
      expect(docker.claudeArgs()).toHaveLength(2)
      expect((await message(ok, a.id)).status._tag).toBe('unanswered')
      expect((await message(ok, b.id)).status._tag).toBe('unanswered')
      const cStatus = restart === 'plain' ? 'pending' : 'unanswered'
      expect((await message(ok, c.id)).status._tag).toBe(cStatus)

      docker.script({})
      const d = await ok(send('D', a.sessionId))
      await settled(ok, d.id)
      expect((await message(ok, c.id)).status._tag).toBe(
        restart === 'plain' ? 'answered' : 'unanswered',
      )
    } finally {
      docker.holdPs(false)
      docker.failPs(false)
      await last?.stop()
      rmSync(first.home, { recursive: true, force: true })
      docker.remove()
    }
  })
}

test('Host の環境に CLAUDE_CODE_RESUME_INTERRUPTED_TURN があっても、Agent Sandbox には渡さない', async () => {
  const docker = fakeDocker()
  const h = await startHost('http://localhost:5173', {
    ...docker.env,
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1',
  })
  try {
    const { ok } = await clientOf(h)
    await settled(ok, (await ok(send('hi'))).id)
    const args = docker.claudeArgs()[0]!
    expect(args).toContain('-e CLAUDE_CODE_ENTRYPOINT')
    expect(args).not.toContain('CLAUDE_CODE_RESUME_INTERRUPTED_TURN')
  } finally {
    await h.stop()
    docker.remove()
  }
})
