import { afterAll, beforeAll, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { HostApi, hostTokenPath } from '@kurumi/host-api'
import { Effect } from 'effect'
import { flow } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

import { fakeDocker, startHost } from './testing/harness.ts'

const docker = fakeDocker()
let host: Awaited<ReturnType<typeof startHost>>
beforeAll(async () => {
  host = await docker.start()
})
afterAll(async () => {
  await host.stop()
  docker.remove()
})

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
  const templates = await ok((c) => c.connections.templates())
  expect(templates.map((t) => [t.name, t.plugin])).toEqual([
    ['anthropic', undefined],
    ['github', 'github'],
  ])
  expect(JSON.stringify(templates)).not.toContain('secretField')
})

test('Connection を足し、一覧に出し、消す。秘密はどの応答にも出ない', async () => {
  const secret = 'github_pat_never-shown'
  const added = await ok((c) =>
    c.connections.add({ payload: { template: 'github', name: 'gh', secret } }),
  )
  expect(added.name).toBe('gh')
  expect(added.plugin).toBe('github')
  expect(added.enabled).toBe(true)
  const anthropic = await ok((c) =>
    c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-never-shown' } }),
  )
  expect(anthropic.plugin).toBeUndefined()
  const listed = await ok((c) => c.connections.list())
  expect(listed.map((x) => [x.name, x.plugin, x.enabled])).toEqual([
    ['anthropic', undefined, true],
    ['gh', 'github', true],
  ])
  const disabled = await ok((c) =>
    c.connections.setEnabled({ params: { name: 'gh' }, payload: { enabled: false } }),
  )
  expect(disabled).toMatchObject({ name: 'gh', enabled: false })
  expect((await ok((c) => c.connections.list())).map((x) => x.enabled)).toEqual([true, false])
  await ok((c) => c.connections.setEnabled({ params: { name: 'gh' }, payload: { enabled: true } }))
  expect(JSON.stringify([added, listed])).not.toContain(secret)
  expect(JSON.stringify([added, listed])).not.toContain('sk-ant-oat-never-shown')
  expect(JSON.stringify(listed)).not.toContain('secretField')
  await ok((c) => c.connections.remove({ params: { name: 'anthropic' } }))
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
    await failure((c) =>
      c.connections.setEnabled({ params: { name: 'nope' }, payload: { enabled: true } }),
    ),
  ).toMatchObject({ _tag: 'ConnectionNotFound', name: 'nope' })
  expect(await failure((c) => c.messages.send({ payload: { text: 'hi' } }))).toMatchObject({
    _tag: 'MessageRejected',
  })
  expect(await failure((c) => c.messages.get({ params: { id: 'nope' } }))).toMatchObject({
    _tag: 'MessageNotFound',
  })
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

test('Docker が見つからない Host は、Action の一覧だけを断り、ほかの操作は今までどおり動く', async () => {
  const noDocker = await startHost('http://localhost:5173', { PATH: dirname(process.execPath) })
  try {
    const client = (
      f: (c: HttpApiClient.ForApi<typeof HostApi>) => Effect.Effect<unknown, unknown>,
    ) =>
      Effect.runPromise(
        HttpApiClient.make(HostApi, {
          baseUrl: noDocker.url,
          transformClient: HttpClient.mapRequest(
            flow(HttpClientRequest.bearerToken(noDocker.token)),
          ),
        }).pipe(Effect.flatMap(f), Effect.result, Effect.provide(FetchHttpClient.layer)),
      )
    const actions = await client((c) => c.actions.list())
    expect(actions).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ActionsUnavailable' } })
    expect(await client((c) => c.status())).toMatchObject({ _tag: 'Success' })
    expect(await client((c) => c.connections.list())).toMatchObject({
      _tag: 'Success',
      success: [],
    })
  } finally {
    await noDocker.stop()
  }
})

test('Action の一覧を読めない Host は、Plugin を持つ有効な Connection がある Run だけを、理由を添えて失敗させる', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'kurumi-fake-docker-'))
  // image inspect だけが通り、イメージの中身を読む docker run は失敗する
  writeFileSync(
    join(bin, 'docker'),
    '#!/bin/sh\ncase "$1 $2" in\n"image inspect") exit 0;;\n"run --rm") echo "no actions here" >&2; exit 1;;\n*) exit 1;;\nesac\n',
  )
  chmodSync(join(bin, 'docker'), 0o755)
  const fake = await startHost('http://localhost:5173', {
    PATH: `${bin}:${dirname(process.execPath)}`,
  })
  try {
    const client = <A, E>(f: (c: HttpApiClient.ForApi<typeof HostApi>) => Effect.Effect<A, E>) =>
      Effect.runPromise(
        HttpApiClient.make(HostApi, {
          baseUrl: fake.url,
          transformClient: HttpClient.mapRequest(flow(HttpClientRequest.bearerToken(fake.token))),
        }).pipe(Effect.flatMap(f), Effect.provide(FetchHttpClient.layer)),
      )
    await client((c) =>
      c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }),
    )
    await client((c) =>
      c.connections.add({ payload: { template: 'github', secret: 'github_pat_x' } }),
    )
    const finished = async () => {
      const { status } = await client((c) => c.messages.send({ payload: { text: 'hi' } }))
      if (status._tag !== 'delivered') throw new Error('the Message was not handed to a Run')
      const { runId } = status
      for (let i = 0; i < 100; i++) {
        const run = await client((c) => c.runs.get({ params: { id: runId } }))
        if (run.status._tag !== 'running') return run
        await Bun.sleep(100)
      }
      throw new Error('the Run did not finish')
    }
    const withPlugin = await finished()
    expect(withPlugin.status).toMatchObject({ _tag: 'failed' })
    const reason = withPlugin.status._tag === 'failed' ? withPlugin.status.reason : ''
    expect(reason).toContain('the Action list is unavailable:')
    expect(reason).toContain('no actions here')

    await client((c) =>
      c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: false } }),
    )
    const withoutPlugin = await finished()
    expect(withoutPlugin.status).toMatchObject({ _tag: 'failed' })
    const other = withoutPlugin.status._tag === 'failed' ? withoutPlugin.status.reason : ''
    expect(other).not.toContain('Action list')
  } finally {
    await fake.stop()
    rmSync(bin, { recursive: true, force: true })
  }
})
