import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Request } from '@kurumi/host-api'

import { hostClient, until } from './testing/client.ts'
import { fakeDocker } from './testing/harness.ts'

const newHome = () => realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-host-')))

const databaseOf = (home: string) => {
  const db = new Database(join(home, 'kurumi.db'))
  try {
    const tables = db
      .query<{ n: number }, []>("select count(*) as n from sqlite_master where type = 'table'")
      .get()!.n
    return {
      version: db.query<{ user_version: number }, []>('pragma user_version').get()!.user_version,
      tables,
      runs:
        tables === 0 ? 0 : db.query<{ n: number }, []>('select count(*) as n from runs').get()!.n,
    }
  } finally {
    db.close()
  }
}

test('kurumi.db のスキーマの版が Host の知る版より新しいか、版 7 より古いと、Host は何も変えずに版を挙げて止まる', async () => {
  const docker = fakeDocker()
  const home = newHome()
  try {
    for (const version of [99, 6]) {
      const db = new Database(join(home, 'kurumi.db'), { create: true })
      db.run(`pragma user_version = ${version}`)
      db.close()
      const exited = await docker.startThatExits(home)
      expect(exited.code).not.toBe(0)
      expect(exited.output).toContain(`schema version ${version}`)
      expect(databaseOf(home)).toEqual({ version, tables: 0, runs: 0 })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('kurumi.db が無いのに Session のディレクトリがあると、Host はそのディレクトリを挙げて止まり、ディレクトリを消さない', async () => {
  const docker = fakeDocker()
  const home = newHome()
  const dir = join(home, 'sessions', '44444444-4444-4444-8444-444444444444')
  try {
    mkdirSync(join(dir, 'projects'), { recursive: true })
    const exited = await docker.startThatExits(home)
    expect(exited.code).not.toBe(0)
    expect(exited.output).toContain(dir)
    expect(exited.output).toContain('not in a new kurumi.db')
    expect(databaseOf(home)).toEqual({ version: 0, tables: 0, runs: 0 })
    expect(existsSync(join(dir, 'projects'))).toBe(true)
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

const sendAndFinish =
  (docker: ReturnType<typeof fakeDocker>, ok: ReturnType<typeof hostClient>['ok']) => async () => {
    const startedBefore = docker.claudeArgs().length
    const message: Request = await ok((c) => c.messages.send({ payload: { text: 'hi' } }))
    if (message.status._tag !== 'delivered') throw new Error('the message was not handed to a run')
    const { runId } = message.status
    await until(
      () => docker.claudeArgs(),
      (lines) => lines.length === startedBefore + 1,
    )
    await ok((c) => c.runs.cancel({ params: { id: runId } }))
    await until(
      () => ok((c) => c.runs.get({ params: { id: runId } })),
      (r) => r.status._tag !== 'running',
    )
    return { sessionId: message.sessionId, runId }
  }

const sessionsFinished = async (docker: ReturnType<typeof fakeDocker>) => {
  const h = await docker.start()
  const ok = hostClient(h).ok
  await ok((c) => c.connections.add({ payload: { template: 'anthropic', secret: 'sk-ant-oat-x' } }))
  return { h, ok, ...(await sendAndFinish(docker, ok)()) }
}

const deleteRow = (home: string, sessionId: string) => {
  const db = new Database(join(home, 'kurumi.db'))
  db.run('pragma foreign_keys = on')
  db.query('delete from sessions where id = ?').run(sessionId)
  db.close()
}

test('Session を消す途中で落ちて、行が消えた後にディレクトリが sessions/ か tmp/ に残っても、起こし直すと残らず、Session は一覧に出ない', async () => {
  const docker = fakeDocker()
  const first = await sessionsFinished(docker)
  const home = first.h.home
  try {
    await first.h.kill()
    deleteRow(home, first.sessionId)
    expect(readdirSync(join(home, 'sessions'))).toEqual([first.sessionId])
    const afterRow = await docker.start(home)
    let trash: string
    try {
      expect(readdirSync(join(home, 'sessions'))).toEqual([])
      expect(await hostClient(afterRow).ok((c) => c.sessions.list())).toEqual([])
      const started = await sendAndFinish(docker, hostClient(afterRow).ok)()
      await afterRow.kill()
      deleteRow(home, started.sessionId)
      trash = `removed-${started.sessionId}`
      renameSync(join(home, 'sessions', started.sessionId), join(home, 'tmp', trash))
    } finally {
      await afterRow.kill()
    }
    const afterRename = await docker.start(home)
    try {
      expect(readdirSync(join(home, 'sessions'))).toEqual([])
      expect(readdirSync(join(home, 'tmp'))).not.toContain(trash)
      expect(await hostClient(afterRename).ok((c) => c.sessions.list())).toEqual([])
      expect(await hostClient(afterRename).ok((c) => c.runs.list())).toEqual([])
    } finally {
      await afterRename.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('会話記録のディレクトリが無い Session も消せる', async () => {
  const docker = fakeDocker()
  const { h, ok, sessionId } = await sessionsFinished(docker)
  try {
    rmSync(join(h.home, 'sessions', sessionId), { recursive: true })
    await ok((c) => c.sessions.remove({ params: { id: sessionId } }))
    expect(await ok((c) => c.sessions.list())).toEqual([])
  } finally {
    await h.stop()
    docker.remove()
  }
})
