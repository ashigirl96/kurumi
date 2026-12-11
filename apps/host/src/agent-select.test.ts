import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { finishedRun, kurumiTest, runIdOf } from './testing/kurumi.ts'

test('Agent を作ると Grant の無い状態で一覧に並び、名前の規則に外れるか重なる名前は断り、Default Agent は替えられて起こし直しても残る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const first = yield* t.open()
      const { kurumi } = first
      expect((yield* kurumi.listAgents).map((a) => [a.name, a.default])).toEqual([
        ['default', true],
      ])

      const created = yield* kurumi.createAgent('work')
      expect(created).toMatchObject({ name: 'work', default: false })
      expect(yield* kurumi.listGrants('work')).toEqual([])
      for (const bad of ['Work', '-work', 'a b', '', 'x'.repeat(64)])
        expect(yield* Effect.flip(kurumi.createAgent(bad))).toMatchObject({ _tag: 'AgentRejected' })
      expect(yield* Effect.flip(kurumi.createAgent('work'))).toMatchObject({
        _tag: 'AgentRejected',
      })
      expect(yield* Effect.flip(kurumi.setDefaultAgent('nobody'))).toMatchObject({
        _tag: 'AgentNotFound',
        name: 'nobody',
      })

      yield* kurumi.setDefaultAgent('work')
      expect((yield* kurumi.listAgents).map((a) => [a.name, a.default])).toEqual([
        ['default', false],
        ['work', true],
      ])

      yield* first.stop
      const again = yield* t.open()
      expect((yield* again.kurumi.listAgents).map((a) => [a.name, a.default])).toEqual([
        ['default', false],
        ['work', true],
      ])
    }),
  ))

test('Agent を指定した Request はその Agent の Session を始め、省くと Default Agent、続ける Session の Agent は変わらず、Session だけを指す', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.createAgent('work')

      const missing = yield* Effect.flip(kurumi.sendMessage({ text: 'hi', agent: 'work' }))
      expect(missing).toMatchObject({ _tag: 'MessageRejected' })
      expect(missing.message).toContain('Grant')
      expect(t.sandbox.runs()).toHaveLength(0)

      yield* kurumi.addGrant({ connection: 'anthropic', agent: 'work' })
      const work = yield* kurumi.sendMessage({ text: 'hi', agent: 'work' })
      const run = yield* t.sandbox.run(0)
      expect(run.agentId).not.toBe('')
      expect((yield* kurumi.getSession(work.sessionId)).session.agent).toBe('work')

      const plain = yield* kurumi.sendMessage({ text: 'hi' })
      const plainRun = yield* t.sandbox.run(1)
      expect(plainRun.agentId).not.toBe(run.agentId)
      expect((yield* kurumi.getSession(plain.sessionId)).session.agent).toBe('default')

      yield* kurumi.setDefaultAgent('work')
      const afterSwitch = yield* kurumi.sendMessage({ text: 'again' })
      expect((yield* kurumi.getSession(afterSwitch.sessionId)).session.agent).toBe('work')

      const follow = yield* kurumi.sendMessage({ text: 'more', sessionId: plain.sessionId })
      expect(follow.sessionId).toBe(plain.sessionId)
      expect((yield* kurumi.getSession(plain.sessionId)).session.agent).toBe('default')
      expect(
        yield* Effect.flip(
          kurumi.sendMessage({ text: 'x', sessionId: plain.sessionId, agent: 'work' }),
        ),
      ).toMatchObject({ _tag: 'MessageRejected' })
      expect(yield* Effect.flip(kurumi.sendMessage({ text: 'x', agent: 'nobody' }))).toMatchObject({
        _tag: 'AgentNotFound',
        name: 'nobody',
      })

      plainRun.read()
      plainRun.answer('ok')
      yield* finishedRun(kurumi, runIdOf(plain))
    }),
  ))

const byId = (list: readonly { id: string; agent: string }[]) =>
  Object.fromEntries(list.map((s) => [s.id, s.agent]))

test('Session の一覧は Agent を示し、Agent で絞り込める', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.createAgent('work')
      yield* kurumi.addGrant({ connection: 'anthropic', agent: 'work' })
      const a = yield* kurumi.sendMessage({ text: 'a' })
      const b = yield* kurumi.sendMessage({ text: 'b', agent: 'work' })
      expect(byId(yield* kurumi.listSessions())).toEqual({
        [a.sessionId]: 'default',
        [b.sessionId]: 'work',
      })
      expect(byId(yield* kurumi.listSessions('work'))).toEqual({ [b.sessionId]: 'work' })
      expect(byId(yield* kurumi.listSessions('default'))).toEqual({ [a.sessionId]: 'default' })
      expect(yield* Effect.flip(kurumi.listSessions('nobody'))).toMatchObject({
        _tag: 'AgentNotFound',
      })
    }),
  ))

test('Grant の操作と Action の一覧は、知らない Agent を AgentNotFound で答え、Agent を選んだ Action の一覧はその Agent の Grant から決まる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      t.sandbox.actions([
        { plugin: 'github', action: 'issue.get', access: 'read', description: 'Get an issue' },
      ])
      const { kurumi } = yield* t.open()
      yield* kurumi.createAgent('work')
      expect(yield* Effect.flip(kurumi.listGrants('nobody'))).toMatchObject({
        _tag: 'AgentNotFound',
        name: 'nobody',
      })
      expect(
        yield* Effect.flip(kurumi.addGrant({ connection: 'anthropic', agent: 'nobody' })),
      ).toMatchObject({ _tag: 'AgentNotFound' })
      expect(yield* Effect.flip(kurumi.removeGrant('anthropic', 'nobody'))).toMatchObject({
        _tag: 'AgentNotFound',
      })
      expect(yield* Effect.flip(kurumi.listActions('nobody'))).toMatchObject({
        _tag: 'AgentNotFound',
      })
      yield* kurumi.addConnection({ template: 'github', secret: 'github_pat_x' })
      yield* kurumi.addGrant({ connection: 'github' })
      expect((yield* kurumi.listActions()).map((a) => a.plugin)).toEqual(['github'])
      expect((yield* kurumi.listActions('default')).map((a) => a.plugin)).toEqual(['github'])
      expect(yield* kurumi.listActions('work')).toEqual([])
    }),
  ))

test('Agent の Run に渡る材料は、その Agent の Grant だけから作られ、ほかの Agent の Connection・Plugin・宛先を含まない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      t.sandbox.actions([
        { plugin: 'github', action: 'issue.get', access: 'read', description: 'Get an issue' },
      ])
      const { kurumi } = yield* t.open()
      yield* kurumi.addConnection({ template: 'github', secret: 'github_pat_secret-of-default' })
      yield* kurumi.addGrant({ connection: 'github' })
      yield* kurumi.createAgent('work')
      yield* kurumi.addGrant({ connection: 'anthropic', agent: 'work' })

      yield* kurumi.sendMessage({ text: 'a' })
      yield* kurumi.sendMessage({ text: 'b', agent: 'work' })
      const personal = yield* (yield* t.sandbox.run(0)).setup
      const work = yield* (yield* t.sandbox.run(1)).setup

      expect(new Set(personal.credentials.keys())).toEqual(
        new Set(['api.anthropic.com:443', 'api.github.com:443', 'github.com:443']),
      )
      expect([...work.credentials.keys()]).toEqual(['api.anthropic.com:443'])
      expect(JSON.stringify([...work.credentials.values()])).not.toContain('secret-of-default')
      expect(work.codemodeConfig).not.toContain('github')
      expect(work.actionGuide).not.toContain('github')
      expect(personal.codemodeConfig).toContain('github')
      expect(personal.actionGuide).toContain('github')
    }),
  ))
