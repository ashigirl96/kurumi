import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'

import { openShell, readyClient, until } from './testing/client.ts'
import { fakeDocker } from './testing/harness.ts'

const withHost = async (
  use: (
    h: Awaited<ReturnType<ReturnType<typeof fakeDocker>['start']>>,
    d: ReturnType<typeof fakeDocker>,
  ) => Promise<void>,
) => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    await use(h, docker)
  } finally {
    await h.stop()
    docker.remove()
  }
}

const gatewaySockets = (home: string) => {
  const runs = join(home, 'tmp', 'runs')
  try {
    return readdirSync(runs).map((id) => join(runs, id, 'gateway', 'gateway.sock'))
  } catch {
    return []
  }
}

const accepts = (socketPath: string) =>
  new Promise<boolean>((resolve) => {
    const s = connect(socketPath)
    s.once('connect', () => (s.destroy(), resolve(true)))
    s.once('error', () => resolve(false))
  })

test('Docker がコンテナを消せなくても、Grant を外した操作は、Run の Credential Gateway が止まってから返り、Run は利用者の中断になる', async () => {
  await withHost(async (h, docker) => {
    const { ok } = await readyClient(h)
    const sent = await ok((c) => c.messages.send({ payload: { text: 'hi' } }))
    await until(
      () => docker.claudeArgs(),
      (a) => a.length > 0 && a[0] !== '',
    )
    const [socket] = await until(
      () => gatewaySockets(h.home),
      (s) => s.length === 1,
    )
    expect(await accepts(socket!)).toBe(true)

    docker.failRemoval()
    await ok((c) => c.grants.remove({ params: { connection: 'anthropic' }, query: {} }))
    expect(await accepts(socket!)).toBe(false)

    const run = await until(
      () => ok((c) => c.sessions.get({ params: { id: sent.sessionId } })),
      (d) => d.runs[0]?.status._tag === 'interrupted',
    )
    expect(run.runs[0]!.status).toEqual({ _tag: 'interrupted', by: 'user' })
    expect(docker.removed().length).toBeGreaterThan(0)
  })
}, 30_000)

test('準備中の Shell は、Grant を外されると、Credential Gateway も Agent Sandbox も作らずに断られる', async () => {
  await withHost(async (h, docker) => {
    const { ok } = await readyClient(h)
    await ok((c) => c.connections.add({ payload: { template: 'github', secret: 'github_pat_x' } }))
    await ok((c) => c.grants.add({ payload: { connection: 'github' } }))
    const before = docker.imageChecks()
    const release = docker.holdImage()
    const shell = await openShell(h)
    await until(
      () => docker.imageChecks(),
      (n) => n > before,
    )
    await ok((c) =>
      c.connections.replaceCredential({
        params: { name: 'github' },
        payload: { secret: 'github_pat_new' },
      }),
    )
    release()
    await shell.closed
    expect(shell.frames()).toEqual([expect.objectContaining({ _tag: 'ShellRejected' })])
    expect(docker.shellArgs()).toEqual([])
    expect(gatewaySockets(h.home).length).toBe(0)
  })
}, 30_000)
