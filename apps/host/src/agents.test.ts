import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { version7 } from './db/migrations.ts'
import { readyClient, until } from './testing/client.ts'
import { fakeDocker } from './testing/harness.ts'

const sessionId = '11111111-1111-4111-8111-111111111111'

const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

/** 版 7 の kurumi.db と共有の `agent/` を持つ、更新前の Kurumi Home */
const legacyHome = () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-host-')))
  const db = new Database(join(home, 'kurumi.db'), { create: true })
  db.run(version7)
  db.run('pragma user_version = 7')
  db.query('insert into sessions (id, created_at) values (?, 1)').run(sessionId)
  db.query(
    "insert into messages (id, session_id, kind, text, created_at, outcome, run_id) values ('44444444-4444-4444-8444-444444444444', ?, 'request', 'hi', 1, null, null)",
  ).run(sessionId)
  db.query(
    "insert into schedules (id, name, prompt, rule, max_lateness_ms, paused, since, created_at, updated_at) values ('sch1', 'daily', 'p', '{}', 1, 1, 1, 1, 1)",
  ).run()
  db.close()
  put(join(home, 'agent', 'CLAUDE.md'), 'user instructions')
  put(join(home, 'agent', 'workspace', 'out'), 'artifact')
  put(join(home, 'sessions', sessionId, 'projects', 'x', 'a.jsonl'), '{}\n')
  return home
}

const read = <T>(home: string, sql: string) => {
  const db = new Database(join(home, 'kurumi.db'), { readonly: true })
  try {
    return db.query<T, []>(sql).all()
  } finally {
    db.close()
  }
}

const agentsOf = (home: string) =>
  read<{ id: string; name: string }>(home, 'select id, name from agents')
const defaultOf = (home: string) =>
  read<{ agent_id: string }>(home, 'select agent_id from default_agent')

test('更新前の Kurumi Home は、Host の起動で default の Agent に移り、Run と Shell はその置き場と名札で動く', async () => {
  const docker = fakeDocker()
  const home = legacyHome()
  try {
    const h = await docker.start(home)
    try {
      const [agent] = agentsOf(home)
      expect(agentsOf(home)).toHaveLength(1)
      expect(agent!.name).toBe('default')
      expect(defaultOf(home)).toEqual([{ agent_id: agent!.id }])
      expect(read(home, 'select agent_id from sessions')).toEqual([{ agent_id: agent!.id }])
      expect(read(home, 'select agent_id from schedules')).toEqual([{ agent_id: agent!.id }])
      expect(existsSync(join(home, 'agent'))).toBe(false)
      const agentHome = join(home, 'agents', agent!.id)
      expect(readFileSync(join(agentHome, 'CLAUDE.md'), 'utf8')).toBe('user instructions')
      expect(readFileSync(join(agentHome, 'workspace', 'out'), 'utf8')).toBe('artifact')

      const { ok } = await readyClient(h)
      await ok((c) => c.messages.send({ payload: { text: 'again', sessionId } }))
      const [line] = await until(docker.claudeArgs, (l) => l.length === 1)
      expect(line).toContain(`${agentHome}:/home/kurumi`)
      expect(line).toContain(`dev.kurumi.agent=${agent!.id}`)
    } finally {
      await h.terminate()
    }

    // 移行の後の変更は、起動し直しても読み直されず、上書きされない
    const [agent] = agentsOf(home)
    put(join(home, 'agents', agent!.id, 'workspace', 'later'), 'later')
    const again = await docker.start(home)
    try {
      expect(agentsOf(home)).toEqual([agent!])
      expect(readFileSync(join(home, 'agents', agent!.id, 'workspace', 'later'), 'utf8')).toBe(
        'later',
      )
      expect(readFileSync(join(home, 'agents', agent!.id, 'CLAUDE.md'), 'utf8')).toBe(
        'user instructions',
      )
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('新しい Kurumi Home には、default が Default Agent として 1 つだけある', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const [agent] = agentsOf(h.home)
    expect(agentsOf(h.home)).toHaveLength(1)
    expect(agent!.name).toBe('default')
    expect(defaultOf(h.home)).toEqual([{ agent_id: agent!.id }])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('kurumi.db だけ進んで Agent Home が古い置き場に残った形から起こすと、Agent Home だけが移る', async () => {
  const docker = fakeDocker()
  const home = legacyHome()
  try {
    await (await docker.start(home)).terminate()
    const [agent] = agentsOf(home)
    const moved = join(home, 'agents', agent!.id)
    rmSync(join(home, 'agents'), { recursive: true })
    put(join(home, 'agent', 'CLAUDE.md'), 'user instructions')

    const again = await docker.start(home)
    try {
      expect(agentsOf(home)).toEqual([agent!])
      expect(readFileSync(join(moved, 'CLAUDE.md'), 'utf8')).toBe('user instructions')
      expect(existsSync(join(home, 'agent'))).toBe(false)
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Agent Home の移す先が既にあると、Host は理由を示して起動を断り、どちらの中身も消さない', async () => {
  const docker = fakeDocker()
  const home = legacyHome()
  try {
    await (await docker.start(home)).terminate()
    const [agent] = agentsOf(home)
    put(join(home, 'agent', 'CLAUDE.md'), 'old')
    put(join(home, 'agents', agent!.id, 'CLAUDE.md'), 'new')

    const exited = await docker.startThatExits(home)
    expect(exited.code).not.toBe(0)
    expect(exited.output).toContain(join(home, 'agents', agent!.id))
    expect(readFileSync(join(home, 'agent', 'CLAUDE.md'), 'utf8')).toBe('old')
    expect(readFileSync(join(home, 'agents', agent!.id, 'CLAUDE.md'), 'utf8')).toBe('new')
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Host API は Agent を消し、Default Agent と無い Agent の削除を理由つきで断り、消した後に同じ名前で作り直せる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await readyClient(h)
    await ok((c) => c.agents.create({ payload: { name: 'dev' } }))
    expect(await failure((c) => c.agents.remove({ params: { name: 'default' } }))).toMatchObject({
      _tag: 'AgentRejected',
    })
    expect(await failure((c) => c.agents.remove({ params: { name: 'nobody' } }))).toMatchObject({
      _tag: 'AgentNotFound',
    })
    await ok((c) => c.agents.remove({ params: { name: 'dev' } }))
    expect((await ok((c) => c.agents.list())).map((a) => a.name)).toEqual(['default'])
    await ok((c) => c.agents.create({ payload: { name: 'dev' } }))
  } finally {
    await h.stop()
    docker.remove()
  }
}, 30_000)
