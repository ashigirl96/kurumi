import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { kurumiInstructionsDir } from '@kurumi/agent/image'
import { transcriptDirName } from '@kurumi/agent/sandbox'
import { type Message } from '@kurumi/host-api'

import { type HostClient, readyClient, until } from './testing/client.ts'
import { fakeDocker } from './testing/harness.ts'

type Ok = Awaited<ReturnType<typeof readyClient>>['ok']

const send =
  (sessionId?: string, text = 'hi') =>
  (c: HostClient) =>
    c.messages.send({ payload: { text, sessionId } })

const deliveredRunId = (m: Message) => {
  if (m.status._tag !== 'delivered') throw new Error(`not delivered: ${JSON.stringify(m.status)}`)
  return m.status.runId
}

const begun = async (ok: Ok, sessionId?: string) => {
  const sent = await ok(send(sessionId))
  return ok((c) => c.runs.get({ params: { id: deliveredRunId(sent) } }))
}

/** Go のモジュールのキャッシュのように、Agent が書き込みを許さずに残すディレクトリ */
const readOnlyTree = (dir: string) => {
  const leaf = join(dir, 'go', 'pkg', 'mod', 'example.com', 'dep@v1.0.0')
  mkdirSync(leaf, { recursive: true })
  writeFileSync(join(leaf, 'go.mod'), 'module example.com/dep')
  chmodSync(leaf, 0o555)
}

const remove = (id: string) => (c: HostClient) => c.sessions.remove({ params: { id } })

const projectsOf = (home: string, sid: string) => join(home, 'sessions', sid, 'projects')

test('Kurumi Home の DB は所有者だけが読み書きでき、Run の記録のディレクトリは作らない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await readyClient(h)
    const first = await ok(send())
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    expect(statSync(join(h.home, 'kurumi.db')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(h.home, 'sessions', first.sessionId, 'runs'))).toBe(false)
  } finally {
    await h.stop()
    docker.remove()
  }
})

const treeOf = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const path = join(e.parentPath, e.name)
        return [relative(dir, path), readFileSync(path, 'utf8')]
      }),
  )

const ruleOf = (home: string) => {
  const path = join(home, 'etc', 'claude-code', '.claude', 'rules', 'kurumi-actions.md')
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

const configOf = (home: string): { connections: { name: string; plugin: string }[] } =>
  JSON.parse(readFileSync(join(home, 'etc', 'codemode', 'config.json'), 'utf8'))

const kurumiOnly = (rule: string | undefined) =>
  rule?.includes('- kurumi.schedules.list [read] List Schedules\n') === true &&
  !rule.includes('github.issue.get')

test('Host は Kurumi Home に、Kurumi の Action だけの案内と、Connection の無い Codemode の設定を作る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    await begun((await readyClient(h)).ok)
    await until(() => ruleOf(h.home), kurumiOnly)
    expect(configOf(h.home)).toEqual({ connections: [] })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Action の案内と Codemode の設定は、Connection の追加・無効化・有効化・削除と Host の起動で、Kurumi Home に 1 組だけ作り直す', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await readyClient(h)
    await ok((c) => c.connections.add({ payload: { template: 'github', secret: 'github_pat_x' } }))
    expect(ruleOf(h.home)).toContain('- github.issue.get [read] Get an issue')
    expect(configOf(h.home).connections).toEqual([
      expect.objectContaining({ name: 'github', plugin: 'github' }),
    ])
    expect(readFileSync(join(h.home, 'etc', 'codemode', 'config.json'), 'utf8')).not.toContain(
      'github_pat_x',
    )

    await ok((c) =>
      c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: false } }),
    )
    expect(kurumiOnly(ruleOf(h.home))).toBe(true)
    expect(configOf(h.home)).toEqual({ connections: [] })

    await h.kill()
    rmSync(join(h.home, 'etc'), { recursive: true })
    const disabled = await docker.start(h.home)
    try {
      await until(() => ruleOf(h.home), kurumiOnly)
      expect(configOf(h.home)).toEqual({ connections: [] })
      const again = await readyClient(disabled)
      await again.ok((c) =>
        c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: true } }),
      )
      expect(ruleOf(h.home)).toContain('github.issue.get')
      await disabled.kill()
      rmSync(join(h.home, 'etc'), { recursive: true })
      const enabled = await docker.start(h.home)
      try {
        await until(
          () => ruleOf(h.home),
          (r) => r?.includes('github.issue.get') ?? false,
        )
        expect(configOf(h.home).connections.map((c) => c.name)).toEqual(['github'])
        await (
          await readyClient(enabled)
        ).ok((c) => c.connections.remove({ params: { name: 'github' } }))
        expect(kurumiOnly(ruleOf(h.home))).toBe(true)
        expect(configOf(h.home)).toEqual({ connections: [] })
      } finally {
        await enabled.stop()
      }
    } finally {
      await disabled.kill()
    }
  } finally {
    rmSync(h.home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Connection が有効でも Plugin が無効なら、Codemode の設定と Action の案内から外れ、Host を起こし直しても Connection の有効・無効の切り替えでも変わらず、Plugin を有効にすると戻る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await readyClient(h)
    await ok((c) => c.connections.add({ payload: { template: 'github', secret: 'github_pat_x' } }))
    await ok((c) =>
      c.connections.setPluginEnabled({ params: { name: 'github' }, payload: { enabled: false } }),
    )
    expect(kurumiOnly(ruleOf(h.home))).toBe(true)
    expect(configOf(h.home)).toEqual({ connections: [] })

    await h.kill()
    rmSync(join(h.home, 'etc'), { recursive: true })
    const restarted = await docker.start(h.home)
    try {
      await until(() => ruleOf(h.home), kurumiOnly)
      expect(configOf(h.home)).toEqual({ connections: [] })
      const again = await readyClient(restarted)
      await again.ok((c) =>
        c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: false } }),
      )
      await again.ok((c) =>
        c.connections.setEnabled({ params: { name: 'github' }, payload: { enabled: true } }),
      )
      expect(kurumiOnly(ruleOf(h.home))).toBe(true)
      expect(configOf(h.home)).toEqual({ connections: [] })

      await again.ok((c) =>
        c.connections.setPluginEnabled({ params: { name: 'github' }, payload: { enabled: true } }),
      )
      expect(ruleOf(h.home)).toContain('- github.issue.get [read] Get an issue')
      expect(configOf(h.home).connections.map((c) => c.name)).toEqual(['github'])
    } finally {
      await restarted.stop()
    }
  } finally {
    rmSync(h.home, { recursive: true, force: true })
    docker.remove()
  }
})

test('Host を起こすと、Kurumi Home の etc/claude-code は正本と Action の案内になり、利用者が足したものは消える', async () => {
  const docker = fakeDocker()
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-host-')))
  mkdirSync(join(home, 'etc', 'claude-code', '.claude', 'rules'), { recursive: true })
  writeFileSync(join(home, 'etc', 'claude-code', 'CLAUDE.md'), 'edited by hand')
  writeFileSync(join(home, 'etc', 'claude-code', '.claude', 'rules', 'mine.md'), 'mine')
  const h = await docker.start(home)
  try {
    await until(() => ruleOf(home), kurumiOnly)
    const installed = treeOf(join(home, 'etc', 'claude-code'))
    const { '.claude/rules/kurumi-actions.md': rule, ...rest } = installed
    expect(rest).toEqual(treeOf(kurumiInstructionsDir))
    expect(kurumiOnly(rule)).toBe(true)
    expect(Object.keys(installed)).toContain('CLAUDE.md')
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Host が作る形でない Session の ID と、知らない欄を持つ Message の送信の要求を断り、パスに使わない', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await readyClient(h)
    const made = await ok(send())
    const outside = join(h.home, 'outside')
    mkdirSync(outside)
    for (const id of [
      made.sessionId.toUpperCase(),
      crypto.randomUUID(),
      '../outside',
      `${made.sessionId}/../../outside`,
    ]) {
      expect(await failure(send(id))).toMatchObject({ _tag: 'SessionNotFound', id })
      expect(await failure((c) => c.sessions.get({ params: { id } }))).toMatchObject({
        _tag: 'SessionNotFound',
      })
      expect(await failure(remove(id))).toMatchObject({ _tag: 'SessionNotFound' })
    }
    expect(readdirSync(outside)).toEqual([])

    const response = await fetch(`${h.url}/api/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hi',
        connectionNames: ['anthropic'],
        unknown: 'x',
      }),
    })
    expect(response.status).toBe(400)
    expect(readdirSync(join(h.home, 'sessions'))).toEqual([made.sessionId])
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Host を Run の途中で kill -9 で止めて起こし直すと、Session と記録と作業ファイルは残り、その Run は Tool Call も出来事も無い interrupted（host）になる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  const home = h.home
  try {
    const run = await begun((await readyClient(h)).ok)
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    writeFileSync(join(home, 'agent', 'workspace', 'draft.txt'), 'draft')
    // Session を作る途中で落ちた Host が残すもの
    const halfMade = `session-${crypto.randomUUID()}`
    mkdirSync(join(home, 'tmp', halfMade, 'projects'), { recursive: true })
    readOnlyTree(join(home, 'tmp', 'runs', run.id, 'home'))
    await h.kill()

    const again = await docker.start(home)
    try {
      const { ok } = await readyClient(again)
      expect(await ok((c) => c.runs.get({ params: { id: run.id } }))).toMatchObject({
        status: { _tag: 'interrupted', by: 'host' },
        events: [],
        toolCalls: [],
      })
      expect(await ok((c) => c.sessions.list())).toEqual([
        { id: run.sessionId, createdAt: run.startedAt },
      ])
      expect(readdirSync(join(home, 'tmp'))).not.toContain(halfMade)
      expect(readdirSync(join(home, 'tmp'))).not.toContain('runs')
      expect(readdirSync(join(home, 'sessions'))).toEqual([run.sessionId])
      expect(readFileSync(join(home, 'agent', 'workspace', 'draft.txt'), 'utf8')).toBe('draft')
      expect(await ok(send(run.sessionId))).toMatchObject({ sessionId: run.sessionId })
    } finally {
      await again.stop()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    docker.remove()
  }
})

test('動いている Run を止めると、片付けを終えてから interrupted（user）の Run を返し、同じ Session の次の Run を始められる', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok } = await readyClient(h)
    const run = await begun(ok)
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    readOnlyTree(join(h.home, 'tmp', 'runs', run.id, 'home'))

    const cancelled = await ok((c) => c.runs.cancel({ params: { id: run.id } }))
    expect(cancelled).toMatchObject({
      id: run.id,
      status: { _tag: 'interrupted', by: 'user' },
      finishedAt: expect.any(Number),
    })
    expect(readdirSync(join(h.home, 'tmp', 'runs'))).toEqual([])
    expect(await ok((c) => c.runs.cancel({ params: { id: run.id } }))).toEqual(cancelled)
    expect(await ok((c) => c.runs.get({ params: { id: run.id } }))).toEqual(cancelled)

    expect(await ok(send(run.sessionId))).toMatchObject({ sessionId: run.sessionId })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('Session を消すと、会話記録と Session Workspace と Run の記録が消え、Agent Home の中身と Agent が置いたリンクの先は残り、別の Session の Run は動き続ける', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await readyClient(h)
    const run = await begun(ok)
    const sid = run.sessionId
    await until(docker.claudeArgs, (lines) => lines.length === 1)
    await ok((c) => c.runs.cancel({ params: { id: run.id } }))
    const other = await begun(ok)
    const outside = join(docker.bin, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'host')
    chmodSync(outside, 0o500)
    const projects = projectsOf(h.home, sid)
    writeFileSync(join(h.home, 'agent', 'workspace', 'kept.txt'), 'kept')
    writeFileSync(join(h.home, 'agent', 'CLAUDE.md'), 'instructions')
    const sessionWorkspace = join(h.home, 'sessions', sid, 'workspace')
    writeFileSync(join(sessionWorkspace, 'clone.txt'), 'clone')
    symlinkSync(outside, join(sessionWorkspace, 'dir-link'))
    mkdirSync(projects, { recursive: true })
    symlinkSync(outside, join(projects, transcriptDirName))
    symlinkSync(join(outside, 'keep.txt'), join(projects, 'file-link'))
    readOnlyTree(projects)
    readOnlyTree(sessionWorkspace)

    await ok(remove(sid))
    expect((await ok((c) => c.sessions.list())).map((x) => x.id)).toEqual([other.sessionId])
    expect(await failure((c) => c.sessions.get({ params: { id: sid } }))).toMatchObject({
      _tag: 'SessionNotFound',
    })
    expect(await failure(send(sid))).toMatchObject({ _tag: 'SessionNotFound', id: sid })
    expect(await failure((c) => c.runs.get({ params: { id: run.id } }))).toMatchObject({
      _tag: 'RunNotFound',
    })
    expect(readdirSync(join(h.home, 'sessions'))).toEqual([other.sessionId])
    expect(readdirSync(join(h.home, 'tmp')).filter((n) => n.includes(sid))).toEqual([])
    expect(readFileSync(join(h.home, 'agent', 'workspace', 'kept.txt'), 'utf8')).toBe('kept')
    expect(readFileSync(join(h.home, 'agent', 'CLAUDE.md'), 'utf8')).toBe('instructions')
    expect(existsSync(join(h.home, 'sessions', other.sessionId, 'workspace'))).toBe(true)
    expect(readdirSync(outside)).toEqual(['keep.txt'])
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('host')
    expect(statSync(outside).mode & 0o777).toBe(0o500)
    chmodSync(outside, 0o700)
    expect(await ok((c) => c.runs.get({ params: { id: other.id } }))).toMatchObject({
      status: { _tag: 'running' },
    })
    expect(await failure(remove(sid))).toMatchObject({ _tag: 'SessionNotFound', id: sid })
  } finally {
    await h.stop()
    docker.remove()
  }
})

test.each(['session', '.claude'])(
  'agent/%s が本物のディレクトリでないと、Run は始まらずにその道筋を挙げて失敗し、リンクの先には何も作らない',
  async (name) => {
    const docker = fakeDocker()
    const h = await docker.start()
    try {
      const { ok } = await readyClient(h)
      const first = await begun(ok)
      await until(docker.claudeArgs, (lines) => lines.length === 1)
      await ok((c) => c.runs.cancel({ params: { id: first.id } }))
      const outside = join(docker.bin, 'outside')
      mkdirSync(outside)
      const link = join(h.home, 'agent', name)
      rmSync(link, { recursive: true })
      symlinkSync(outside, link)

      const sent = await ok(send(first.sessionId))
      const run = await until(
        () => ok((c) => c.runs.get({ params: { id: deliveredRunId(sent) } })),
        (r) => r.status._tag !== 'running',
      )
      expect(run.status).toMatchObject({ _tag: 'failed', reason: expect.stringContaining(link) })
      expect(docker.claudeArgs()).toHaveLength(1)
      expect(readdirSync(outside)).toEqual([])
    } finally {
      await h.stop()
      docker.remove()
    }
  },
)

test('denied-hosts に名前でない行があると、行番号付きの理由で Run の開始を断り、直せば次の Run から通る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await readyClient(h)
    const path = h.deniedHosts
    writeFileSync(path, '# 拒否する名前\n\nexample.test\nnot a host\n')
    const rejected = await failure(send())
    expect(rejected).toMatchObject({ _tag: 'MessageRejected' })
    expect(JSON.stringify(rejected)).toContain(`${path}:4`)
    writeFileSync(path, 'Example.TEST.\n[::1]\n')
    await ok(send())
  } finally {
    await h.stop()
    docker.remove()
  }
})

test('denied-hosts が無いと、そのパスを挙げて Run の開始を断り、空のファイルを置けば次の Run から通る', async () => {
  const docker = fakeDocker()
  const h = await docker.start()
  try {
    const { ok, failure } = await readyClient(h)
    rmSync(h.deniedHosts)
    const rejected = await failure(send())
    expect(rejected).toMatchObject({ _tag: 'MessageRejected' })
    expect(JSON.stringify(rejected)).toContain(h.deniedHosts)
    writeFileSync(h.deniedHosts, '')
    expect((await ok(send())).id).toBeString()
  } finally {
    await h.stop()
    docker.remove()
  }
})
