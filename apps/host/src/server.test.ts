import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { type Action, hostTokenPath } from '@kurumi/host-api'
import type { Effect } from 'effect'

import { type HostClient, hostClient } from './testing/client.ts'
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

const ok = <A, E>(f: (c: HostClient) => Effect.Effect<A, E>) => hostClient(host).ok(f)

const failure = <A, E>(f: (c: HostClient) => Effect.Effect<A, E>) => hostClient(host).failure(f)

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
  expect(added.plugin).toEqual({ name: 'github' })
  const anthropic = await ok((c) =>
    c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-never-shown' } }),
  )
  expect(anthropic.plugin).toBeUndefined()
  const listed = await ok((c) => c.connections.list())
  expect(listed.map((x) => [x.name, x.plugin])).toEqual([
    ['anthropic', undefined],
    ['gh', { name: 'github' }],
  ])
  expect(await ok((c) => c.grants.list({ query: {} }))).toEqual([])
  expect(JSON.stringify([added, listed])).not.toContain(secret)
  expect(JSON.stringify([added, listed])).not.toContain('sk-ant-oat-never-shown')
  expect(JSON.stringify(listed)).not.toContain('secretField')
  await ok((c) => c.connections.remove({ params: { name: 'anthropic' } }))
  await ok((c) => c.connections.remove({ params: { name: 'gh' } }))
  expect(await ok((c) => c.connections.list())).toEqual([])
})

test('Credential を差し替えても、Connection の名前・宛先・Grant は保たれ、新しい秘密はどの応答にも出ない', async () => {
  const added = await ok((c) =>
    c.connections.add({ payload: { template: 'github', name: 'gh', secret: 'github_pat_old' } }),
  )
  const granted = await ok((c) => c.grants.add({ payload: { connection: 'gh' } }))
  const replaced = await ok((c) =>
    c.connections.replaceCredential({
      params: { name: 'gh' },
      payload: { secret: 'github_pat_never-shown-new' },
    }),
  )
  expect(replaced).toEqual(added)
  expect(await ok((c) => c.connections.list())).toEqual([added])
  expect(await ok((c) => c.grants.list({ query: {} }))).toEqual([granted])
  expect(JSON.stringify(replaced)).not.toContain('never-shown-new')
  expect(
    await failure((c) =>
      c.connections.replaceCredential({
        params: { name: 'gh' },
        payload: { secret: 'sk-ant-oat-x' },
      }),
    ),
  ).toMatchObject({ _tag: 'ConnectionRejected' })
  expect(
    await failure((c) =>
      c.connections.replaceCredential({
        params: { name: 'nope' },
        payload: { secret: 'github_pat_x' },
      }),
    ),
  ).toMatchObject({ _tag: 'ConnectionNotFound', name: 'nope' })
  await ok((c) => c.connections.remove({ params: { name: 'gh' } }))
})

test('Grant を足し、一覧に出し、Plugin を切り替え、外す。Connection を消すと Grant も消える', async () => {
  await ok((c) =>
    c.connections.add({ payload: { template: 'github', name: 'gh', secret: 'github_pat_x' } }),
  )
  const added = await ok((c) => c.grants.add({ payload: { connection: 'gh' } }))
  expect(added).toMatchObject({ connection: 'gh', plugin: { name: 'github', enabled: true } })
  expect(await ok((c) => c.grants.list({ query: {} }))).toEqual([added])
  const off = await ok((c) =>
    c.grants.setPluginEnabled({ params: { connection: 'gh' }, payload: { enabled: false } }),
  )
  expect(off.plugin).toEqual({ name: 'github', enabled: false })
  await ok((c) => c.grants.remove({ params: { connection: 'gh' }, query: {} }))
  expect(await ok((c) => c.grants.list({ query: {} }))).toEqual([])
  await ok((c) => c.grants.add({ payload: { connection: 'gh' } }))
  await ok((c) => c.connections.remove({ params: { name: 'gh' } }))
  expect(await ok((c) => c.grants.list({ query: {} }))).toEqual([])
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
  await ok((c) => c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }))
  expect(
    await failure((c) =>
      c.grants.setPluginEnabled({
        params: { connection: 'anthropic' },
        payload: { enabled: true },
      }),
    ),
  ).toMatchObject({ _tag: 'GrantRejected', message: expect.stringContaining('has no Grant') })
  await ok((c) => c.grants.add({ payload: { connection: 'anthropic' } }))
  expect(
    await failure((c) =>
      c.grants.setPluginEnabled({
        params: { connection: 'anthropic' },
        payload: { enabled: true },
      }),
    ),
  ).toMatchObject({ _tag: 'GrantRejected', message: 'connection anthropic has no Plugin' })
  expect(await failure((c) => c.grants.add({ payload: { connection: 'nope' } }))).toMatchObject({
    _tag: 'GrantRejected',
  })
  expect(await failure((c) => c.grants.list({ query: { agent: 'nobody' } }))).toMatchObject({
    _tag: 'AgentNotFound',
    name: 'nobody',
  })
  await ok((c) => c.connections.remove({ params: { name: 'anthropic' } }))
  expect(await failure((c) => c.messages.send({ payload: { text: 'hi' } }))).toMatchObject({
    _tag: 'MessageRejected',
  })
  expect(await failure((c) => c.messages.get({ params: { id: 'nope' } }))).toMatchObject({
    _tag: 'RequestNotFound',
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

test('動いている Host と同じ Kurumi Home で起こした 2 つ目の Host は、錠で落ち、トークンを替えない', async () => {
  const second = await docker.startThatExits(host.home)
  expect(second.code).not.toBe(0)
  expect(readFileSync(hostTokenPath(host.home), 'utf8')).toBe(host.token)
  await ok((c) => c.status())
}, 30_000)

test('動いている Host と同じ port で起こした 2 つ目の Host は、別の Kurumi Home でも落ち、トークンを書かない', async () => {
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-host-')))
  try {
    const second = await docker.startThatExits(other, Number(new URL(host.url).port))
    expect(second.code).not.toBe(0)
    expect(existsSync(hostTokenPath(other))).toBe(false)
    expect(readFileSync(hostTokenPath(host.home), 'utf8')).toBe(host.token)
  } finally {
    rmSync(other, { recursive: true, force: true })
  }
}, 30_000)

test('Docker が見つからない Host は、Action の一覧だけを断り、ほかの操作は今までどおり動く', async () => {
  const noDocker = await startHost('http://localhost:5173', { PATH: dirname(process.execPath) })
  try {
    const client = hostClient(noDocker)
    expect(await client.failure((c) => c.actions.list({ query: {} }))).toMatchObject({
      _tag: 'ActionsUnavailable',
    })
    await client.ok((c) => c.status())
    expect(await client.ok((c) => c.connections.list())).toEqual([])
  } finally {
    await noDocker.stop()
  }
})

test('Action の一覧は、kurumi と、Default Agent の Grant の有効な Plugin の Action だけを返す', async () => {
  const github: Action = {
    plugin: 'github',
    action: 'issue.get',
    access: 'read',
    description: 'Get an issue',
  }
  const kurumi: Action = {
    plugin: 'kurumi',
    action: 'schedules.list',
    access: 'read',
    description: 'List Schedules',
  }
  const listed = () => ok((c) => c.actions.list({ query: {} }))
  expect(await listed()).toEqual([kurumi])
  await ok((c) =>
    c.connections.add({ payload: { template: 'github', name: 'gh', secret: 'github_pat_x' } }),
  )
  try {
    expect(await listed()).toEqual([kurumi])
    await ok((c) => c.grants.add({ payload: { connection: 'gh' } }))
    expect(await listed()).toEqual([github, kurumi])
    await ok((c) =>
      c.grants.setPluginEnabled({ params: { connection: 'gh' }, payload: { enabled: false } }),
    )
    expect(await listed()).toEqual([kurumi])
    await ok((c) =>
      c.grants.setPluginEnabled({ params: { connection: 'gh' }, payload: { enabled: true } }),
    )
    await ok((c) => c.grants.remove({ params: { connection: 'gh' }, query: {} }))
    expect(await listed()).toEqual([kurumi])
  } finally {
    await ok((c) => c.connections.remove({ params: { name: 'gh' } }))
  }
})

test('Host API は Agent を作って一覧に出し、Default Agent を替え、知らない Agent を AgentNotFound で答え、Action の一覧は選んだ Agent の Grant から決まる', async () => {
  expect((await ok((c) => c.agents.list())).map((a) => [a.name, a.default])).toEqual([
    ['default', true],
  ])
  expect(await ok((c) => c.agents.create({ payload: { name: 'work' } }))).toMatchObject({
    name: 'work',
    default: false,
  })
  expect(await failure((c) => c.agents.create({ payload: { name: 'Work' } }))).toMatchObject({
    _tag: 'AgentRejected',
  })
  expect(await failure((c) => c.agents.setDefault({ payload: { name: 'nobody' } }))).toMatchObject({
    _tag: 'AgentNotFound',
    name: 'nobody',
  })
  await ok((c) =>
    c.connections.add({ payload: { template: 'github', name: 'gh', secret: 'github_pat_x' } }),
  )
  try {
    await ok((c) => c.grants.add({ payload: { connection: 'gh', agent: 'work' } }))
    const plugins = (agent?: string) =>
      ok((c) => c.actions.list({ query: { agent } })).then((l) => l.map((a) => a.plugin))
    expect(await plugins('work')).toEqual(['github', 'kurumi'])
    expect(await plugins()).toEqual(['kurumi'])
    await ok((c) => c.agents.setDefault({ payload: { name: 'work' } }))
    expect(await plugins()).toEqual(['github', 'kurumi'])
    expect(await failure((c) => c.actions.list({ query: { agent: 'nobody' } }))).toMatchObject({
      _tag: 'AgentNotFound',
    })
    expect(await failure((c) => c.sessions.list({ query: { agent: 'nobody' } }))).toMatchObject({
      _tag: 'AgentNotFound',
    })
  } finally {
    await ok((c) => c.agents.setDefault({ payload: { name: 'default' } }))
    await ok((c) => c.connections.remove({ params: { name: 'gh' } }))
  }
})

test('Action の一覧を読めない Host は、すべての Run を理由を添えて失敗させ、Host API は動き続ける', async () => {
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
    const { ok: client } = hostClient(fake)
    await client((c) =>
      c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }),
    )
    await client((c) => c.grants.add({ payload: { connection: 'anthropic' } }))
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
    const run = await finished()
    expect(run.status).toMatchObject({ _tag: 'failed' })
    const reason = run.status._tag === 'failed' ? run.status.reason : ''
    expect(reason).toContain('the Action list is unavailable:')
    expect(reason).toContain('no actions here')
    expect((await client((c) => c.connections.list())).length).toBeGreaterThan(0)
  } finally {
    await fake.stop()
    rmSync(bin, { recursive: true, force: true })
  }
})
