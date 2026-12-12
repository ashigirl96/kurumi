import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Clock, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { agentHomeDir, sessionDir } from './home.ts'
import type { Kurumi } from './kurumi.ts'
import { type Harness, finishedRun, kurumiTest, runIdOf } from './testing/kurumi.ts'

type Host = Kurumi['Service']

const query = <T>(home: string, sql: string, ...params: string[]) => {
  const db = new Database(join(home, 'kurumi.db'), { readonly: true })
  try {
    return db.query<T, string[]>(sql).all(...params)
  } finally {
    db.close()
  }
}

const idOf = (home: string, name: string) =>
  query<{ id: string }>(home, 'select id from agents where name = ?', name)[0]?.id

/** Agent の Agent Home と、その Session の置き場に、消えるはずの印を置く */
const mark = (home: string, agentId: string, sessionIds: readonly string[]) => {
  const agent = agentHomeDir(home, agentId)
  mkdirSync(join(agent, 'workspace'), { recursive: true })
  writeFileSync(join(agent, 'workspace', 'mine'), 'x')
  for (const sid of sessionIds) {
    mkdirSync(join(sessionDir(home, sid), 'projects'), { recursive: true })
    writeFileSync(join(sessionDir(home, sid), 'projects', 'log'), 'x')
  }
}

const withWorker = (kurumi: Host, name = 'dev') =>
  Effect.gen(function* () {
    yield* kurumi.createAgent(name)
    yield* kurumi.addGrant({ connection: 'anthropic', agent: name })
  })

test('Agent を消すと、Agent Home・Session・Schedule・Grant が消え、同じ名前で作り直した Agent は何も引き継がない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi, home } = yield* t.open()
      yield* withWorker(kurumi)
      const sent = yield* kurumi.sendMessage({ text: 'hi', agent: 'dev' })
      const run = yield* t.sandbox.run(0)
      run.read()
      run.answer('ok')
      yield* finishedRun(kurumi, runIdOf(sent))
      yield* kurumi.addSchedule(
        { name: 's', prompt: 'p', rule: { kind: 'once', at: '2099-01-01T00:00:00+00:00' } },
        idOf(home, 'dev'),
      )
      const oldId = idOf(home, 'dev')!
      mark(home, oldId, [sent.sessionId])

      yield* kurumi.deleteAgent('dev')

      expect((yield* kurumi.listAgents).map((a) => a.name)).toEqual(['default'])
      expect(existsSync(agentHomeDir(home, oldId))).toBe(false)
      expect(existsSync(sessionDir(home, sent.sessionId))).toBe(false)
      expect(query(home, 'select id from sessions')).toEqual([])
      expect(query(home, 'select id from schedules')).toEqual([])

      yield* kurumi.createAgent('dev')
      expect(idOf(home, 'dev')).not.toBe(oldId)
      expect(yield* kurumi.listGrants('dev')).toEqual([])
      expect(yield* kurumi.listSessions('dev')).toEqual([])
      expect(yield* kurumi.listSchedules(idOf(home, 'dev'))).toEqual([])
    }),
  ))

test('Default Agent と、準備中を含めて Run か Shell が動いている Agent の削除は、理由を分けて断り、何も消さない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi, home } = yield* t.open()
      yield* withWorker(kurumi)
      const id = idOf(home, 'dev')!
      mark(home, id, [])

      const isDefault = yield* Effect.flip(kurumi.deleteAgent('default'))
      expect(isDefault).toMatchObject({ _tag: 'AgentRejected' })
      expect(isDefault.message).toContain('Default Agent')
      expect(yield* Effect.flip(kurumi.deleteAgent('nobody'))).toMatchObject({
        _tag: 'AgentNotFound',
      })

      const hold = t.sandbox.holdRuns()
      const sent = yield* kurumi.sendMessage({ text: 'hi', agent: 'dev' })
      yield* hold.arrived
      const preparing = yield* Effect.flip(kurumi.deleteAgent('dev'))
      expect(preparing).toMatchObject({ _tag: 'AgentRejected' })
      expect(preparing.message).toContain('Run or Shell')
      hold.release()
      const run = yield* t.sandbox.run(0)
      run.read()
      run.answer('ok')
      yield* finishedRun(kurumi, runIdOf(sent))

      const shell = yield* kurumi.openShell({
        sessionId: sent.sessionId,
        columns: 80,
        rows: 24,
        output: () => {},
      })
      const shelled = yield* Effect.flip(kurumi.deleteAgent('dev'))
      expect(shelled.message).toContain('Run or Shell')
      yield* shell.close

      expect(existsSync(agentHomeDir(home, id))).toBe(true)
      expect((yield* kurumi.listAgents).map((a) => a.name)).toEqual(['default', 'dev'])
      yield* kurumi.deleteAgent('dev')
      expect(existsSync(agentHomeDir(home, id))).toBe(false)
    }),
  ))

const idle = (t: Harness, kurumi: Host) =>
  Effect.gen(function* () {
    const sent = yield* kurumi.sendMessage({ text: 'hi', agent: 'dev' })
    const run = yield* t.sandbox.run(0)
    run.read()
    run.answer('ok')
    yield* finishedRun(kurumi, runIdOf(sent))
    return sent.sessionId
  })

test('消している途中の Agent は、Request・続きの Request・Shell を断り、同じ名前の Agent も二重の削除も断り、削除が終わると名前が空く', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* withWorker(kurumi)
      const sessionId = yield* idle(t, kurumi)
      const hold = t.sandbox.holdClear()
      const deleting = yield* Effect.forkChild(kurumi.deleteAgent('dev'))
      yield* hold.arrived

      expect(yield* Effect.flip(kurumi.sendMessage({ text: 'x', agent: 'dev' }))).toMatchObject({
        _tag: 'AgentNotFound',
      })
      const next = yield* Effect.flip(kurumi.sendMessage({ text: 'x', sessionId }))
      expect(next).toMatchObject({ _tag: 'MessageRejected' })
      expect(next.message).toContain('being deleted')
      const shell = yield* Effect.flip(
        kurumi.openShell({ sessionId, columns: 80, rows: 24, output: () => {} }),
      )
      expect(shell).toMatchObject({ _tag: 'ShellRejected' })
      const created = yield* Effect.flip(kurumi.createAgent('dev'))
      expect(created.message).toContain('being deleted')
      expect(yield* Effect.flip(kurumi.deleteAgent('dev'))).toMatchObject({
        _tag: 'AgentRejected',
      })
      expect((yield* kurumi.listAgents).map((a) => a.name)).toEqual(['default'])
      expect(t.sandbox.runs()).toHaveLength(1)

      hold.release()
      yield* Fiber.join(deleting)
      yield* kurumi.createAgent('dev')
    }),
  ))

test('消している途中の Agent の Schedule は、Occurrence を記録せず Run も始めない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi, home } = yield* t.open()
        yield* withWorker(kurumi)
        const at = (yield* Clock.currentTimeMillis) + 2_000
        const made = yield* kurumi.addSchedule(
          { name: 's', prompt: 'p', rule: { kind: 'once', at: new Date(at).toISOString() } },
          idOf(home, 'dev'),
        )
        const hold = t.sandbox.holdClear()
        const deleting = yield* Effect.forkChild(kurumi.deleteAgent('dev'))
        yield* hold.arrived
        yield* TestClock.adjust('1 hour')
        expect(query(home, 'select id from occurrences')).toEqual([])
        expect(t.sandbox.runs()).toHaveLength(0)
        expect(query(home, 'select id from schedules')).toEqual([{ id: made.id }])
        hold.release()
        yield* Fiber.join(deleting)
        expect(query(home, 'select id from schedules')).toEqual([])
      }),
    { testClock: true },
  ))

test('Host が削除の途中で落ちても、起動し直すと、消しかけの Agent は何も受け付けず、削除が最後まで進み、Grant の無い同じ名前の Agent を作り直せる', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const first = yield* t.open()
        yield* withWorker(first.kurumi)
        const sessionId = yield* idle(t, first.kurumi)
        const oldId = idOf(first.home, 'dev')!
        mark(first.home, oldId, [sessionId])
        yield* first.kurumi.addSchedule(
          { name: 's', prompt: 'p', rule: { kind: 'once', at: '2099-01-01T00:00:00+00:00' } },
          oldId,
        )
        yield* first.stop
        // 印を付けた直後に落ちた形
        const db = new Database(join(first.home, 'kurumi.db'))
        db.query('update agents set deleting = 1 where id = ?').run(oldId)
        db.close()

        const again = yield* t.open()
        expect(query(first.home, 'select id from agents where id = ?', oldId)).toEqual([])
        expect(query(first.home, 'select id from sessions')).toEqual([])
        expect(query(first.home, 'select id from schedules')).toEqual([])
        expect(existsSync(agentHomeDir(first.home, oldId))).toBe(false)
        expect(existsSync(sessionDir(first.home, sessionId))).toBe(false)
        yield* again.kurumi.createAgent('dev')
        expect(yield* again.kurumi.listGrants('dev')).toEqual([])
      }),
    { expectWarnings: [] },
  ))

test('消せずに残った Agent Sandbox は Host の状態に出て、削除と名前の再利用は進み、Host の次の起動で片付く', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const first = yield* t.open()
        yield* withWorker(first.kurumi)
        t.sandbox.leftoverOfAgent(idOf(first.home, 'dev')!)
        yield* first.kurumi.deleteAgent('dev')
        yield* first.kurumi.createAgent('dev')
        expect(yield* first.kurumi.status).toMatchObject({ leftoverSandboxes: 1 })
        yield* first.stop

        t.sandbox.unstick()
        const again = yield* t.open()
        expect(yield* again.kurumi.status).toMatchObject({ leftoverSandboxes: 0 })
      }),
    { expectWarnings: ['could not remove the agent sandboxes'] },
  ))

test('消した Agent の後片付けは、同じ名前で作り直した Agent の Agent Sandbox と置き場を消さない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi, home } = yield* t.open()
      yield* withWorker(kurumi)
      const oldId = idOf(home, 'dev')!
      t.sandbox.leftoverOfAgent(oldId, true)
      yield* kurumi.deleteAgent('dev')
      yield* kurumi.createAgent('dev')
      const newId = idOf(home, 'dev')!
      mark(home, newId, [])
      t.sandbox.leftoverOfAgent(newId)
      expect(newId).not.toBe(oldId)
      expect(existsSync(join(agentHomeDir(home, newId), 'workspace', 'mine'))).toBe(true)
      expect(yield* kurumi.status).toMatchObject({ leftoverSandboxes: 0 })
    }),
  ))
