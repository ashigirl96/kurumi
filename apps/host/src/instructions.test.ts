import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { HostApi, userInstructionsLimits as limits, type Run } from '@kurumi/host-api'
import { Effect, flow } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { HttpApiClient } from 'effect/http-api'

import { fakeDocker } from './testing.ts'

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
  const ok = async <A, E>(f: (c: Client) => Effect.Effect<A, E>) => {
    const r = await call(f)
    if (r._tag === 'Failure') throw new Error(`unexpected failure: ${JSON.stringify(r.failure)}`)
    return r.success
  }
  const failure = async <A, E>(f: (c: Client) => Effect.Effect<A, E>) => {
    const r = await call(f)
    if (r._tag === 'Success') throw new Error('expected a failure')
    return r.failure
  }
  return {
    ok,
    failure,
    write: (path: string, content: string, hash?: string) =>
      ok((c) => c.instructions.write({ payload: { path, content, hash } })),
    read: (path: string) => ok((c) => c.instructions.read({ query: { path } })),
    list: async () =>
      Object.fromEntries((await ok((c) => c.instructions.list())).map((e) => [e.path, e.hash])),
    start: (workspaceId?: string) =>
      ok((c) =>
        c.runs.start({ payload: { prompt: 'hi', connectionNames: ['anthropic'], workspaceId } }),
      ),
    finished: async (id: string): Promise<Run> => {
      for (let i = 0; i < 100; i++) {
        const run = await ok((c) => c.runs.get({ params: { id } }))
        if (run.status._tag !== 'running') return run
        await Bun.sleep(100)
      }
      throw new Error('timed out')
    },
  }
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(50)
  if (!done()) throw new Error('timed out')
}

const withHost = async (
  script: string,
  run: (
    api: Awaited<ReturnType<typeof clientOf>>,
    docker: ReturnType<typeof fakeDocker>,
    h: Awaited<ReturnType<ReturnType<typeof fakeDocker>['start']>>,
  ) => Promise<void>,
  { hang = false } = {},
) => {
  const docker = fakeDocker()
  if (script) docker.agentScript(script)
  if (hang) docker.hang()
  const h = await docker.start()
  try {
    await run(await clientOf(h), docker, h)
  } finally {
    await h.stop()
    docker.remove()
  }
}

test('Kurumi Instructions は、Agent に伝える場所と持ち主の案内を、読み取り専用のファイルとして返す', async () => {
  await withHost('', async ({ ok }) => {
    const files = await ok((c) => c.instructions.kurumi())
    expect(files.map((f) => f.path)).toContain('CLAUDE.md')
    expect(files.find((f) => f.path === 'CLAUDE.md')?.content).toContain('/etc/claude-code')
  })
})

test('User Instructions は、新しいファイルを足し、読んだ hash が古いと書き込みも削除も衝突で断り、不正なパスと上限を超える本文を断る', async () => {
  await withHost('', async (api) => {
    expect(await api.list()).toEqual({})
    const first = await api.write('CLAUDE.md', 'one')
    expect(await api.read('CLAUDE.md')).toEqual({
      path: 'CLAUDE.md',
      content: 'one',
      hash: first.hash,
    })
    expect(
      await api.failure((c) =>
        c.instructions.write({ payload: { path: 'CLAUDE.md', content: 'x' } }),
      ),
    ).toMatchObject({ _tag: 'UserInstructionsConflict' })
    const second = await api.write('CLAUDE.md', 'two', first.hash)
    expect(
      await api.failure((c) =>
        c.instructions.write({ payload: { path: 'CLAUDE.md', content: 'x', hash: first.hash } }),
      ),
    ).toMatchObject({ _tag: 'UserInstructionsConflict', path: 'CLAUDE.md' })
    expect(
      await api.failure((c) =>
        c.instructions.remove({ query: { path: 'CLAUDE.md', hash: first.hash } }),
      ),
    ).toMatchObject({ _tag: 'UserInstructionsConflict' })
    expect((await api.read('CLAUDE.md')).content).toBe('two')

    for (const path of [
      'rules/a.md',
      'skills/Bad/SKILL.md',
      'skills/a/../b',
      'skills/file',
      '/etc/passwd',
    ])
      expect(
        await api.failure((c) => c.instructions.write({ payload: { path, content: 'x' } })),
      ).toMatchObject({ _tag: 'UserInstructionsRejected' })
    expect(
      await api.failure((c) =>
        c.instructions.write({
          payload: { path: 'skills/a/big', content: 'x'.repeat(limits.fileBytes + 1) },
        }),
      ),
    ).toMatchObject({ _tag: 'UserInstructionsRejected' })
    expect(
      await api.failure((c) => c.instructions.read({ query: { path: 'skills/none/SKILL.md' } })),
    ).toMatchObject({ _tag: 'UserInstructionNotFound' })

    await api.ok((c) => c.instructions.remove({ query: { path: 'CLAUDE.md', hash: second.hash } }))
    expect(await api.list()).toEqual({})
  })
})

test('User Instructions は、ファイルの数の上限を超える書き込みを断り、既にあるファイルの書き換えは通す', async () => {
  await withHost('', async (api) => {
    for (let i = 0; i < limits.files - 1; i++) await api.write(`skills/s/f${i}`, 'x')
    const last = await api.write('CLAUDE.md', 'x')
    expect(
      await api.failure((c) =>
        c.instructions.write({ payload: { path: 'skills/s/extra', content: 'x' } }),
      ),
    ).toMatchObject({ _tag: 'UserInstructionsRejected' })
    await api.write('CLAUDE.md', 'y', last.hash)
  })
})

test('Agent が足した・変えた・消したファイルは Kurumi Home の User Instructions に反映され、Run の記録に出る。失敗した Run でも反映する', async () => {
  await withHost(
    `/bin/mkdir -p "$cfg/skills/new"
echo agent > "$cfg/CLAUDE.md"
echo skill > "$cfg/skills/new/SKILL.md"
/bin/rm -r "$cfg/skills/old"
echo ignored > "$cfg/settings.local.json"
echo ignored > "$cfg/rules.md"`,
    async (api, _docker, h) => {
      await api.write('CLAUDE.md', 'user')
      await api.write('skills/old/SKILL.md', 'old')
      const started = await api.start()
      const run = await api.finished(started.id)
      expect(run.status._tag).toBe('failed')
      expect(run.userInstructions).toEqual({
        _tag: 'reflected',
        changes: expect.arrayContaining([
          { path: 'CLAUDE.md', kind: 'modified', result: 'applied' },
          { path: 'skills/new/SKILL.md', kind: 'added', result: 'applied' },
          { path: 'skills/old/SKILL.md', kind: 'removed', result: 'applied' },
        ]),
      })
      expect(Object.keys(await api.list()).toSorted()).toEqual(['CLAUDE.md', 'skills/new/SKILL.md'])
      expect((await api.read('CLAUDE.md')).content).toBe('agent\n')
      expect(existsSync(join(h.home, 'instructions', 'settings.local.json'))).toBe(false)
      expect(existsSync(join(h.home, 'instructions', 'skills', 'old'))).toBe(false)
    },
  )
})

test('Agent が置いた symlink・FIFO・大きすぎるファイル・深すぎる階層は反映せず、理由を記録し、Kurumi Home の外のファイルを変えない', async () => {
  await withHost(
    `outside="$dir/outside"; echo secret > "$outside"
/bin/mkdir -p "$cfg/skills/a/b/c/d/e/f"
/bin/ln -s "$outside" "$cfg/skills/a/link"
/usr/bin/mkfifo "$cfg/skills/a/pipe"
/usr/bin/head -c ${limits.fileBytes + 1} /dev/zero > "$cfg/skills/a/big"
echo deep > "$cfg/skills/a/b/c/d/e/f/SKILL.md"
echo fine > "$cfg/skills/a/SKILL.md"`,
    async (api, docker, h) => {
      const run = await api.finished((await api.start()).id)
      expect(run.userInstructions?._tag).toBe('reflected')
      const changes = run.userInstructions?._tag === 'reflected' ? run.userInstructions.changes : []
      const rejected = changes.filter((c) => c.result === 'rejected').map((c) => c.path)
      expect(rejected.toSorted()).toEqual([
        'skills/a/b/c/d/e/f/SKILL.md',
        'skills/a/big',
        'skills/a/link',
        'skills/a/pipe',
      ])
      for (const change of changes.filter((c) => c.result === 'rejected'))
        expect(change.reason).toBeTruthy()
      expect(Object.keys(await api.list())).toEqual(['skills/a/SKILL.md'])
      expect(readFileSync(join(docker.bin, 'outside'), 'utf8')).toBe('secret\n')
      expect(existsSync(join(h.home, 'instructions', 'skills', 'a', 'link'))).toBe(false)
    },
  )
})

test('Run の間に Host API で直したファイルは Run の変更で上書きされず、衝突として記録される', async () => {
  await withHost(
    `hold
echo agent > "$cfg/CLAUDE.md"
/bin/mkdir -p "$cfg/skills/mine"
echo agent > "$cfg/skills/mine/SKILL.md"`,
    async (api, docker) => {
      const base = await api.write('CLAUDE.md', 'base')
      const started = await api.start()
      await until(() => docker.scriptStarted(started.id))
      await api.write('CLAUDE.md', 'edited meanwhile', base.hash)
      docker.releaseScript(started.id)
      const run = await api.finished(started.id)
      expect(run.userInstructions).toEqual({
        _tag: 'reflected',
        changes: expect.arrayContaining([
          { path: 'CLAUDE.md', kind: 'modified', result: 'conflict' },
          { path: 'skills/mine/SKILL.md', kind: 'added', result: 'applied' },
        ]),
      })
      expect((await api.read('CLAUDE.md')).content).toBe('edited meanwhile')
    },
  )
})

test('2 つの Workspace の Run が同じファイルを変えると、先に終わった Run の変更が残り、後の Run の変更は衝突として記録される', async () => {
  await withHost(
    `hold
echo "agent $id" > "$cfg/CLAUDE.md"`,
    async (api, docker) => {
      await api.write('CLAUDE.md', 'base')
      const a = await api.start()
      const b = await api.start()
      expect(a.workspaceId).not.toBe(b.workspaceId)
      await until(() => docker.scriptStarted(a.id) && docker.scriptStarted(b.id))
      docker.releaseScript(a.id)
      const first = await api.finished(a.id)
      docker.releaseScript(b.id)
      const second = await api.finished(b.id)
      expect(first.userInstructions).toEqual({
        _tag: 'reflected',
        changes: [{ path: 'CLAUDE.md', kind: 'modified', result: 'applied' }],
      })
      expect(second.userInstructions).toEqual({
        _tag: 'reflected',
        changes: [{ path: 'CLAUDE.md', kind: 'modified', result: 'conflict' }],
      })
      expect((await api.read('CLAUDE.md')).content).toBe(`agent ${a.id}\n`)
    },
  )
})

test('ファイルの数が上限を超えた Run は、何も反映せず、理由を記録する', async () => {
  await withHost(
    `echo agent > "$cfg/CLAUDE.md"
/bin/mkdir -p "$cfg/skills/many"
i=0; while [ $i -le ${limits.files} ]; do : > "$cfg/skills/many/f$i"; i=$((i+1)); done`,
    async (api) => {
      await api.write('CLAUDE.md', 'base')
      const run = await api.finished((await api.start()).id)
      expect(run.userInstructions).toEqual({ _tag: 'notReflected', reason: 'tooManyFiles' })
      expect((await api.read('CLAUDE.md')).content).toBe('base')
    },
  )
})

test('Agent Sandbox が消えたと確かめられない Run は、User Instructions を反映せず、Run の /cfg を読まない', async () => {
  for (const unconfirmed of ['failPs', 'leftover'] as const)
    await withHost(
      `hold
echo agent > "$cfg/CLAUDE.md"`,
      async (api, docker) => {
        await api.write('CLAUDE.md', 'base')
        const started = await api.start()
        await until(() => docker.scriptStarted(started.id))
        if (unconfirmed === 'failPs') docker.failPs()
        else docker.leftover(started.workspaceId)
        docker.releaseScript(started.id)
        const run = await api.finished(started.id)
        expect(run.userInstructions).toEqual({
          _tag: 'notReflected',
          reason: 'sandboxNotRemoved',
        })
        expect((await api.read('CLAUDE.md')).content).toBe('base')
      },
    )
})

test('中断した Run の変更も反映する', async () => {
  await withHost(
    `echo agent > "$cfg/CLAUDE.md"
hold`,
    async (api, docker) => {
      await api.write('CLAUDE.md', 'base')
      const started = await api.start()
      await until(() => docker.scriptStarted(started.id))
      const run = await api.ok((c) => c.runs.cancel({ params: { id: started.id } }))
      expect(run.status).toEqual({ _tag: 'interrupted', by: 'user' })
      expect(run.userInstructions).toEqual({
        _tag: 'reflected',
        changes: [{ path: 'CLAUDE.md', kind: 'modified', result: 'applied' }],
      })
      expect((await api.read('CLAUDE.md')).content).toBe('agent\n')
    },
    { hang: true },
  )
})

test('正本が上限を超えていれば、Run を始めず、何が超えたかを失敗の理由にする。直せば次の Run から通る', async () => {
  await withHost('', async (api, _docker, h) => {
    const skills = join(h.home, 'instructions', 'skills', 'many')
    mkdirSync(skills, { recursive: true })
    for (let i = 0; i <= limits.files; i++) writeFileSync(join(skills, `f${i}`), '')
    const run = await api.finished((await api.start()).id)
    expect(run.status).toMatchObject({ _tag: 'failed', reason: expect.stringContaining('200') })
    expect(run.userInstructions).toBeUndefined()
    rmSync(skills, { recursive: true })
    const next = await api.finished((await api.start()).id)
    expect(next.userInstructions).toEqual({ _tag: 'reflected', changes: [] })
  })
})

test('Agent Sandbox は Kurumi Instructions を /etc/claude-code に読み取り専用で mount し、案内は /cfg/rules ではなくそこに置かれる', async () => {
  await withHost(
    `/bin/cp -R "$(dirname "$cfg")/managed" "$dir/managed-copy"
[ -e "$cfg/rules" ] && : > "$dir/cfg-rules"`,
    async (api, docker) => {
      const run = await api.finished((await api.start()).id)
      expect(run.userInstructions).toEqual({ _tag: 'reflected', changes: [] })
      expect(docker.claudeArgs().join(' ')).toMatch(/-v \S+\/managed:\/etc\/claude-code:ro /)
      const managed = join(docker.bin, 'managed-copy')
      expect(readFileSync(join(managed, 'CLAUDE.md'), 'utf8')).toContain('/etc/claude-code')
      expect(existsSync(join(managed, '.claude', 'skills'))).toBe(true)
      expect(
        readFileSync(join(managed, '.claude', 'rules', 'kurumi-actions.md'), 'utf8'),
      ).toContain('No Action is available')
      expect(existsSync(join(docker.bin, 'cfg-rules'))).toBe(false)
    },
  )
})
