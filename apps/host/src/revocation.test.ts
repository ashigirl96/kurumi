import { expect, test } from 'bun:test'

import { Effect, Fiber } from 'effect'

import { finishedRun, kurumiTest, runIdOf, until } from './testing/kurumi.ts'

const github = { template: 'github', secret: 'github_pat_old' }

const withGithub = (t: Parameters<Parameters<typeof kurumiTest>[0]>[0]) =>
  Effect.gen(function* () {
    const host = yield* t.open()
    yield* host.kurumi.addConnection(github)
    yield* host.kurumi.addGrant({ connection: 'github' })
    return host.kurumi
  })

const openShell = (kurumi: Effect.Success<ReturnType<typeof withGithub>>) =>
  kurumi.openShell({ sessionId: undefined, columns: 80, rows: 24, output: () => {} })

test('準備中で止めておいた Run は、Grant を外されると、古い Credential で始まらず、利用者の中断として記録される', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const kurumi = yield* withGithub(t)
      const hold = t.sandbox.holdRuns()
      const request = yield* kurumi.sendMessage({ text: 'hi' })
      yield* hold.arrived
      yield* kurumi.removeGrant('github')
      hold.release()
      const run = yield* finishedRun(kurumi, runIdOf(request))
      expect(run.status).toEqual({ _tag: 'interrupted', by: 'user' })
      const started = yield* Effect.timeoutOption((yield* t.sandbox.run(0)).setup, '50 millis')
      expect(started._tag).toBe('None')
      expect((yield* kurumi.getRequest(request.id)).status._tag).toBe('pending')
    }),
  ))

test('準備中で止めておいた Shell は、Grant を外されると、古い Credential で始まらずに断られる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const kurumi = yield* withGithub(t)
      const hold = t.sandbox.holdShells()
      const opening = yield* Effect.forkChild(Effect.flip(openShell(kurumi)))
      yield* hold.arrived
      yield* kurumi.removeGrant('github')
      hold.release()
      expect(yield* Fiber.join(opening)).toMatchObject({ _tag: 'ShellRejected' })
      expect(t.sandbox.shells()).toEqual([])
    }),
  ))

test('動いている Run は、Grant を外した操作が返った時点で合図を受け、利用者の中断として記録され、処理していない Request は待ちに戻る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const kurumi = yield* withGithub(t)
      const request = yield* kurumi.sendMessage({ text: 'hi' })
      const { revoked } = yield* (yield* t.sandbox.run(0)).setup
      expect(revoked.aborted).toBe(false)
      yield* kurumi.removeGrant('github')
      expect(revoked.aborted).toBe(true)
      const run = yield* finishedRun(kurumi, runIdOf(request))
      expect(run.status).toEqual({ _tag: 'interrupted', by: 'user' })
      expect((yield* kurumi.getRequest(request.id)).status._tag).toBe('pending')
    }),
  ))

test('Connection を消しても、Credential を差し替えても、Grant を持つ Agent の Run と Shell は合図を受ける', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const kurumi = yield* withGithub(t)
      yield* kurumi.sendMessage({ text: 'hi' })
      const run = (yield* (yield* t.sandbox.run(0)).setup).revoked
      yield* openShell(kurumi)
      const shell = t.sandbox.shells()[0]!.request.revoked

      const replaced = yield* kurumi.replaceCredential('github', 'github_pat_new')
      expect(replaced.name).toBe('github')
      expect(JSON.stringify(replaced)).not.toContain('github_pat_new')
      expect([run.aborted, shell.aborted]).toEqual([true, true])
      expect((yield* kurumi.listGrants()).map((g) => g.connection)).toEqual(['anthropic', 'github'])

      yield* kurumi.sendMessage({ text: 'again' })
      const next = yield* until(
        Effect.sync(() => t.sandbox.runs()),
        (r) => r.length === 2,
      )
      const setup = yield* next[1]!.setup
      expect(setup.credentials.get('api.github.com:443')?.secret).toBe('github_pat_new')
      expect(setup.revoked.aborted).toBe(false)

      yield* kurumi.removeConnection('github')
      expect(setup.revoked.aborted).toBe(true)
    }),
  ))

test('Grant を足しても Plugin を切り替えても、動いている Run と Shell は止まらず、次の Run から効く', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const kurumi = yield* t.open().pipe(Effect.map((h) => h.kurumi))
      yield* kurumi.addConnection(github)
      yield* kurumi.sendMessage({ text: 'hi' })
      const run = (yield* (yield* t.sandbox.run(0)).setup).revoked
      yield* openShell(kurumi)
      const shell = t.sandbox.shells()[0]!.request.revoked
      yield* kurumi.addGrant({ connection: 'github' })
      yield* kurumi.setGrantPluginEnabled('github', false)
      expect([run.aborted, shell.aborted]).toEqual([false, false])
    }),
  ))

test('取り消しの後に始める Run は、新しい Grant だけから材料を作る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const kurumi = yield* withGithub(t)
      yield* kurumi.removeGrant('github')
      yield* kurumi.sendMessage({ text: 'hi' })
      const { credentials } = yield* (yield* t.sandbox.run(0)).setup
      expect(credentials.has('api.github.com:443')).toBe(false)
    }),
  ))

test('Agent B の Grant を外しても、Agent A の動いている Run と Shell は合図を受けず、そのまま動き続ける', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const kurumi = yield* withGithub(t)
      yield* kurumi.createAgent('work')
      yield* kurumi.addGrant({ connection: 'anthropic', agent: 'work' })
      yield* kurumi.addGrant({ connection: 'github', agent: 'work' })
      const personal = yield* kurumi.sendMessage({ text: 'a' })
      const work = yield* kurumi.sendMessage({ text: 'b', agent: 'work' })
      const personalSetup = yield* (yield* t.sandbox.run(0)).setup
      const workSetup = yield* (yield* t.sandbox.run(1)).setup
      yield* openShell(kurumi)
      const shell = t.sandbox.shells()[0]!.request.revoked

      yield* kurumi.removeGrant('github', 'work')

      expect(workSetup.revoked.aborted).toBe(true)
      expect(personalSetup.revoked.aborted).toBe(false)
      expect(shell.aborted).toBe(false)
      expect(personalSetup.credentials.has('api.github.com:443')).toBe(true)
      expect((yield* kurumi.getSession(personal.sessionId)).session.runningRunId).toBe(
        runIdOf(personal),
      )
      const stopped = yield* finishedRun(kurumi, runIdOf(work))
      expect(stopped.status).toEqual({ _tag: 'interrupted', by: 'user' })
    }),
  ))
