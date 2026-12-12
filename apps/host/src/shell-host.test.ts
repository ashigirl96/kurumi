import { expect, test } from 'bun:test'
import { rmSync } from 'node:fs'

import { type HostClient, openShell, readyClient, until } from './testing/client.ts'
import { fakeDocker } from './testing/harness.ts'

type Shell = Awaited<ReturnType<typeof openShell>>

const firstFrame = async (shell: Shell) => {
  await until(
    () => shell.frames(),
    (f) => f.length > 0,
  )
  return shell.frames()[0]
}

const send = (sessionId: string) => (c: HostClient) =>
  c.messages.send({ payload: { text: 'hi', sessionId } })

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

test('anthropic の Connection が無くても、Session を指定しない Shell は端末のバイトを往復し、シェルの終了コードで終わる', async () => {
  await withHost(async (h, docker) => {
    const shell = await openShell(h)
    expect(await firstFrame(shell)).toEqual({ _tag: 'opened' })
    shell.send('echo hi-$((1+1))\n')
    await until(
      () => shell.output(),
      (o) => o.includes('hi-2'),
    )
    shell.send('exit 3\n')
    await shell.closed
    expect(shell.frames()).toEqual([{ _tag: 'opened' }, { _tag: 'exited', code: 3 }])
    expect(docker.shellArgs()).toHaveLength(1)
    expect(docker.removed()).toEqual([expect.stringMatching(/^kurumi-shell-/)])
  })
}, 30_000)

test('画面の大きさの変更は、動いているシェルの端末に届く', async () => {
  await withHost(async (h) => {
    const shell = await openShell(h, { columns: 80, rows: 24 })
    await firstFrame(shell)
    shell.send('stty size\n')
    await until(
      () => shell.output(),
      (o) => o.includes('\r\n24 80\r\n'),
    )
    shell.resize(132, 43)
    shell.send('stty size\n')
    await until(
      () => shell.output(),
      (o) => o.includes('\r\n43 132\r\n'),
    )
    shell.close()
    await shell.closed
  })
}, 30_000)

test('存在しない Session は SessionNotFound で、存在しない Agent は AgentNotFound で、読めない denied-hosts は ShellRejected で、繋いだ後の frame として断られ、Agent Sandbox を作らない', async () => {
  await withHost(async (h, docker) => {
    const missing = await openShell(h, { sessionId: crypto.randomUUID() })
    expect(await firstFrame(missing)).toMatchObject({ _tag: 'SessionNotFound' })
    await missing.closed
    const nobody = await openShell(h, { agent: 'nobody' })
    expect(await firstFrame(nobody)).toMatchObject({ _tag: 'AgentNotFound', name: 'nobody' })
    await nobody.closed
    rmSync(h.deniedHosts)
    const noList = await openShell(h)
    expect(await firstFrame(noList)).toMatchObject({ _tag: 'ShellRejected' })
    await noList.closed
    expect(docker.shellArgs()).toEqual([])
  })
}, 30_000)

test('Session を指定した Shell の間、その Session は Request・削除・2 つ目の Shell を断り、閉じると Run を始めずに排他を外す', async () => {
  await withHost(async (h, docker) => {
    const { ok, failure } = await readyClient(h)
    const sent = await ok((c) => c.messages.send({ payload: { text: 'first' } }))
    const sessionId = sent.sessionId
    const run = await until(
      () => ok((c) => c.sessions.get({ params: { id: sessionId } })),
      (d) => d.session.runningRunId !== undefined,
    )

    const whileRunning = await openShell(h, { sessionId })
    expect(await firstFrame(whileRunning)).toMatchObject({
      _tag: 'SessionBusy',
      reason: { _tag: 'running', runId: run.session.runningRunId },
    })
    await whileRunning.closed

    await ok((c) => c.runs.cancel({ params: { id: run.session.runningRunId! } }))
    const before = await ok((c) => c.sessions.get({ params: { id: sessionId } }))
    const shell = await openShell(h, { sessionId })
    expect(await firstFrame(shell)).toEqual({ _tag: 'opened' })

    expect(await failure(send(sessionId))).toMatchObject({
      _tag: 'SessionBusy',
      reason: { _tag: 'shell' },
    })
    expect(await failure((c) => c.sessions.remove({ params: { id: sessionId } }))).toMatchObject({
      _tag: 'SessionBusy',
      reason: { _tag: 'shell' },
    })
    const second = await openShell(h, { sessionId })
    expect(await firstFrame(second)).toMatchObject({
      _tag: 'SessionBusy',
      reason: { _tag: 'shell' },
    })
    await second.closed

    const free = await openShell(h)
    expect(await firstFrame(free)).toEqual({ _tag: 'opened' })
    free.close()
    await free.closed

    shell.close()
    await shell.closed
    await until(
      () => ok((c) => c.sessions.get({ params: { id: sessionId } })),
      (d) => d.session.runningRunId === undefined,
    )
    const after = await until(
      () => ok((c) => c.sessions.get({ params: { id: sessionId } })),
      () => true,
    )
    expect(after.runs).toEqual(before.runs)
    expect(after.messages).toEqual(before.messages)
    expect(docker.removed().filter((n) => n.startsWith('kurumi-shell-'))).toHaveLength(2)
    await until(
      () =>
        ok(send(sessionId)).then(
          () => true,
          () => false,
        ),
      Boolean,
    )
  })
}, 60_000)

test('Session を指定しない Shell は、Run が動いている間も開ける', async () => {
  await withHost(async (h) => {
    const { ok } = await readyClient(h)
    await ok((c) => c.messages.send({ payload: { text: 'first' } }))
    const shell = await openShell(h)
    expect(await firstFrame(shell)).toEqual({ _tag: 'opened' })
    shell.close()
    await shell.closed
  })
}, 30_000)

test('Host を止めると、開いている Shell は終わり、Agent Sandbox は消える', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const shell = await openShell(h)
    expect(await firstFrame(shell)).toEqual({ _tag: 'opened' })
    await h.terminate()
    await shell.closed
    expect(shell.frames()).toEqual([{ _tag: 'opened' }])
    expect(docker.removed()).toEqual([expect.stringMatching(/^kurumi-shell-/)])
  } finally {
    rmSync(h.home, { recursive: true, force: true })
    docker.remove()
  }
}, 30_000)
