import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { HostApi, hostTokenPath } from '@kurumi/host-api'
import { Effect } from 'effect'
import { flow } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

import { startHost } from './testing.ts'

let host: Awaited<ReturnType<typeof startHost>>
beforeAll(async () => {
  host = await startHost('http://localhost:5173')
})
afterAll(() => host.stop())

const call = <A, E>(f: (c: HttpApiClient.ForApi<typeof HostApi>) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    HttpApiClient.make(HostApi, {
      baseUrl: host.url,
      transformClient: HttpClient.mapRequest(flow(HttpClientRequest.bearerToken(host.token))),
    }).pipe(Effect.flatMap(f), Effect.result, Effect.provide(FetchHttpClient.layer)),
  )

const ok = async <A, E>(f: (c: HttpApiClient.ForApi<typeof HostApi>) => Effect.Effect<A, E>) => {
  const r = await call(f)
  if (r._tag === 'Failure') throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`)
  return r.success
}

const failure = async <A, E>(
  f: (c: HttpApiClient.ForApi<typeof HostApi>) => Effect.Effect<A, E>,
) => {
  const r = await call(f)
  if (r._tag === 'Success') throw new Error('expected a failure')
  return r.failure
}

test('Host の状態と雛形を返す', async () => {
  const status = await ok((c) => c.status())
  expect(status.home).toBe(host.home)
  expect(status.runningRuns).toBe(0)
  expect((await ok((c) => c.connections.templates())).map((t) => t.name)).toEqual([
    'anthropic',
    'github',
  ])
})

test('Connection を足し、一覧に出し、消す。秘密はどの応答にも出ない', async () => {
  const secret = 'github_pat_never-shown'
  const added = await ok((c) =>
    c.connections.add({ payload: { template: 'github', name: 'gh', secret } }),
  )
  expect(added.name).toBe('gh')
  const listed = await ok((c) => c.connections.list())
  expect(listed.map((x) => x.name)).toEqual(['gh'])
  expect(JSON.stringify([added, listed])).not.toContain(secret)
  await ok((c) => c.connections.remove({ params: { name: 'gh' } }))
  expect(await ok((c) => c.connections.list())).toEqual([])
})

test('断るときは、型の付いたエラーを返す', async () => {
  expect(
    await failure((c) =>
      c.connections.add({ payload: { template: 'anthropic', secret: 'github_pat_x' } }),
    ),
  ).toMatchObject({ _tag: 'ConnectionRejected' })
  expect(await failure((c) => c.connections.remove({ params: { name: 'nope' } }))).toMatchObject({
    _tag: 'ConnectionNotFound',
    name: 'nope',
  })
  expect(
    await failure((c) => c.runs.start({ payload: { prompt: 'hi', connectionNames: ['nope'] } })),
  ).toMatchObject({ _tag: 'RunRejected' })
  expect(
    await failure((c) => c.runs.start({ payload: { prompt: 'hi', connectionNames: [] } })),
  ).toMatchObject({ _tag: 'RunRejected' })
  expect(await failure((c) => c.runs.get({ params: { id: 'nope' } }))).toMatchObject({
    _tag: 'RunNotFound',
  })
  expect(await ok((c) => c.runs.list())).toEqual([])
})

test('Kurumi Home のトークンが無い・違う要求は、127.0.0.1 からでも断る', async () => {
  const status = (headers: Record<string, string>) =>
    fetch(`${host.url}/api/status`, { headers }).then((r) => r.status)
  expect(await status({})).toBe(403)
  expect(await status({ authorization: 'Bearer wrong' })).toBe(403)
  expect(await status({ authorization: `Bearer ${host.token}` })).toBe(200)
  const add = await fetch(`${host.url}/api/connections`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'github', secret: 'github_pat_no_token' }),
  })
  expect(add.status).toBe(403)
  expect(await ok((c) => c.connections.list())).toEqual([])
})

test('許した Web の出自のほかと、自分の番地でない Host ヘッダーの要求は、トークンがあっても断る', async () => {
  const auth = { authorization: `Bearer ${host.token}` }
  const status = (headers: Record<string, string>) =>
    fetch(`${host.url}/api/status`, { headers: { ...auth, ...headers } }).then((r) => r.status)
  expect(await status({ origin: 'http://localhost:5173' })).toBe(200)
  expect(await status({ origin: 'https://evil.example' })).toBe(403)
  expect(await status({ host: 'evil.example' })).toBe(403)
  const post = await fetch(`${host.url}/api/connections`, {
    method: 'POST',
    headers: { ...auth, origin: 'https://evil.example', 'content-type': 'text/plain' },
    body: JSON.stringify({ template: 'github', secret: 'github_pat_csrf' }),
  })
  expect(post.status).toBe(403)
  expect(await ok((c) => c.connections.list())).toEqual([])
})

test('同じ port で起こした 2 つ目の Host は落ち、動いている Host のトークンを替えない', async () => {
  const second = Bun.spawn(['bun', join(import.meta.dir, 'main.ts')], {
    env: { ...process.env, KURUMI_HOME: host.home, KURUMI_HOST_PORT: new URL(host.url).port },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  expect(await second.exited).not.toBe(0)
  expect(readFileSync(hostTokenPath(host.home), 'utf8')).toBe(host.token)
  expect((await ok((c) => c.status())).pid).not.toBe(second.pid)
})
