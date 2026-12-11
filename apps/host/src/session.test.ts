import { expect, test } from 'bun:test'
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { SessionBusy } from '@kurumi/host-api'
import { Effect, Exit, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import type { Kurumi } from './kurumi.ts'
import type { FakeSandbox } from './testing/fake-sandbox.ts'
import { finishedRun, kurumiTest, runIdOf, until } from './testing/kurumi.ts'

type Host = Kurumi['Service']

const refused = (kurumi: Host, sessionId: string, text = 'hi') =>
  Effect.flip(kurumi.sendMessage({ text, sessionId }))

const staleRefusal = (sid: string) => ({
  _tag: 'SessionBusy',
  id: sid,
  reason: { _tag: 'staleSandbox' },
})

const finishedSession = (kurumi: Host, sandbox: FakeSandbox, index: number, sessionId?: string) =>
  Effect.gen(function* () {
    const sent = yield* kurumi.sendMessage({ text: 'hi', sessionId })
    const agent = yield* sandbox.run(index)
    agent.read()
    agent.answer('hello')
    const run = yield* finishedRun(kurumi, runIdOf(sent))
    return { sid: sent.sessionId, run }
  })

test('Session を指定しない Message は新しい Session を作り、異なる Session の Run は同時に動き、同じ Session に送った Message は動いている Run に渡る', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        const first = yield* kurumi.sendMessage({ text: 'hi' })
        expect(first.sessionId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        )
        const firstRun = runIdOf(first)
        expect(yield* Effect.flip(kurumi.removeSession(first.sessionId))).toMatchObject({
          _tag: 'SessionBusy',
          id: first.sessionId,
          reason: { _tag: 'running', runId: firstRun },
        })
        const agent = yield* t.sandbox.run(0)
        const queued = yield* kurumi.sendMessage({ text: 'later', sessionId: first.sessionId })
        expect(queued.status).toEqual({ _tag: 'delivered', runId: firstRun })

        yield* TestClock.adjust(1)
        const other = yield* kurumi.sendMessage({ text: 'hi' })
        expect(other.sessionId).not.toBe(first.sessionId)
        const otherRun = runIdOf(other)
        yield* t.sandbox.run(1)
        expect((yield* kurumi.listRuns).map((r) => [r.id, r.sessionId, r.status._tag])).toEqual([
          [otherRun, other.sessionId, 'running'],
          [firstRun, first.sessionId, 'running'],
        ])
        expect(yield* kurumi.listSessions()).toEqual([
          {
            id: other.sessionId,
            createdAt: other.receivedAt,
            agent: 'default',
            runningRunId: otherRun,
          },
          {
            id: first.sessionId,
            createdAt: first.receivedAt,
            agent: 'default',
            runningRunId: firstRun,
          },
        ])
        const detail = yield* kurumi.getSession(first.sessionId)
        expect(detail.session.runningRunId).toBe(firstRun)
        expect(detail.runs.map((r) => r.id)).toEqual([firstRun])
        expect(detail.messages.map((m) => [m.text, m._tag === 'request' && m.status._tag])).toEqual(
          [
            ['hi', 'delivered'],
            ['later', 'delivered'],
          ],
        )
        expect(detail.staleSandbox).toBe(false)

        agent.read()
        yield* kurumi.cancelRun(firstRun)
        expect((yield* kurumi.getRequest(queued.id)).status).toEqual({
          _tag: 'unanswered',
          runId: firstRun,
        })
        expect(yield* kurumi.status).toMatchObject({ runningRuns: 1, leftoverSandboxes: 0 })
        const again = yield* kurumi.sendMessage({ text: 'again', sessionId: first.sessionId })
        expect(runIdOf(again)).not.toBe(firstRun)
        expect(yield* kurumi.status).toMatchObject({ runningRuns: 2, leftoverSandboxes: 0 })
      }),
    { testClock: true },
  ))

test('Grant に api.anthropic.com:443 が無い Run は、足りない Grant を示して、始めずに断る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      yield* kurumi.removeGrant('anthropic')
      expect(yield* Effect.flip(kurumi.sendMessage({ text: 'hi' }))).toMatchObject({
        _tag: 'MessageRejected',
        message:
          'Agent default has no Grant for a Connection to api.anthropic.com:443; add one with `kurumi grant add <connection> --agent default` (e.g. anthropic)',
      })
      expect(yield* kurumi.listRuns).toEqual([])
    }),
  ))

test('Agent Sandbox の準備に失敗すると、Run は理由を示して失敗する', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const reason = 'the agent sandbox could not reach the Credential Gateway'
      t.sandbox.failSetup(reason)
      yield* kurumi.sendMessage({ text: 'hi' })
      const [run] = yield* until(kurumi.listRuns, (rs) =>
        rs.some((r) => r.status._tag !== 'running'),
      )
      expect(run!.status).toEqual({ _tag: 'failed', reason })
    }),
  ))

test('終わった Run を止める要求は何も変えずに今の Run を返し、存在しない Run を止める要求は RunNotFound で断る', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const { run } = yield* finishedSession(kurumi, t.sandbox, 0)
      expect(run.status).toEqual({ _tag: 'succeeded' })
      expect(yield* kurumi.cancelRun(run.id)).toEqual(run)
      expect(yield* Effect.flip(kurumi.cancelRun('000000000000'))).toMatchObject({
        _tag: 'RunNotFound',
        id: '000000000000',
      })
    }),
  ))

test('古い Agent Sandbox が消えたと確かめられるまで、その Session の Run の開始と削除を断り、別の Session の Run は始め、Host の状態に残った数を出す', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const first = yield* t.open()
        const { kurumi } = first
        const { sid } = yield* finishedSession(kurumi, t.sandbox, 0)
        const other = yield* finishedSession(kurumi, t.sandbox, 1)
        t.sandbox.leftover(sid)
        const stale = staleRefusal(sid)
        expect(yield* refused(kurumi, sid)).toMatchObject(stale)
        expect(yield* Effect.flip(kurumi.removeSession(sid))).toMatchObject(stale)
        expect((yield* kurumi.getSession(sid)).staleSandbox).toBe(true)
        expect((yield* kurumi.getSession(other.sid)).staleSandbox).toBe(false)
        yield* finishedSession(kurumi, t.sandbox, 2, other.sid)
        yield* finishedSession(kurumi, t.sandbox, 3)
        expect(yield* kurumi.status).toMatchObject({ leftoverSandboxes: 1 })
        yield* first.stop

        const again = yield* t.open()
        const after = again.kurumi
        expect(yield* refused(after, sid)).toMatchObject(stale)
        expect(yield* Effect.flip(after.removeSession(sid))).toMatchObject(stale)
        expect(yield* after.status).toMatchObject({ leftoverSandboxes: 1 })
        t.sandbox.down()
        expect(yield* refused(after, sid)).toMatchObject(stale)
        expect(yield* Effect.flip(after.removeSession(sid))).toMatchObject(stale)
        expect((yield* after.getSession(sid)).staleSandbox).toBe(true)
        expect(yield* after.status).toMatchObject({ leftoverSandboxes: 'unknown' })
        t.sandbox.down(false)
        t.sandbox.leftover(sid, true)
        const next = yield* after.sendMessage({ text: 'hi', sessionId: sid })
        expect(next).toMatchObject({ sessionId: sid })
        const agent = yield* t.sandbox.run(4)
        agent.read()
        agent.answer('hello')
        yield* finishedRun(after, runIdOf(next))
        expect(yield* after.status).toMatchObject({ leftoverSandboxes: 0 })
        yield* after.removeSession(sid)
        expect((yield* after.listSessions()).map((x) => x.id)).not.toContain(sid)
      }),
    {
      expectWarnings: ['could not confirm the old agent sandbox', 'could not remove leftover runs'],
    },
  ))

test('古い Agent Sandbox を確かめている間に Host が落ちると、起こし直した後も Session は全部残っていて、消し直せる', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const { sid, run } = yield* finishedSession(kurumi, t.sandbox, 0)
      const hold = t.sandbox.holdClear()
      const removing = yield* Effect.forkChild(kurumi.removeSession(sid))
      yield* hold.arrived
      const image = t.crashImage()
      hold.release()
      yield* Fiber.await(removing)

      const after = (yield* t.open(image)).kurumi
      const detail = yield* after.getSession(sid)
      expect(detail.runs.map((r) => r.id)).toEqual([run.id])
      yield* after.removeSession(sid)
      expect(yield* after.listSessions()).toEqual([])
    }),
  ))

test('Action の一覧が届く前でも、起こし直した Host の tmp/ は空であり、落ちる前に残ったものは無い', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      yield* t.open()
      const image = t.crashImage()
      mkdirSync(join(image, 'tmp', `removed-${crypto.randomUUID()}`), { recursive: true })
      const release = t.sandbox.holdActions()
      yield* t.open(image)
      expect(readdirSync(join(image, 'tmp'))).toEqual([])
      release()
    }),
  ))

test('Session を消している間に来た Run の開始は削除中という理由で断り、別の Session の Run は始める', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const { sid } = yield* finishedSession(kurumi, t.sandbox, 0)
      const hold = t.sandbox.holdClear()
      const removing = yield* Effect.forkChild(kurumi.removeSession(sid))
      yield* hold.arrived
      const busy = yield* refused(kurumi, sid)
      expect(busy).toMatchObject({ _tag: 'SessionBusy', id: sid, reason: { _tag: 'removing' } })
      // Web は、Host API のクライアントが返す SessionBusy から文を作る
      expect(busy).toBeInstanceOf(SessionBusy)
      expect((yield* kurumi.sendMessage({ text: 'hi' })).sessionId).not.toBe(sid)
      hold.release()
      yield* Fiber.join(removing)
      expect(yield* refused(kurumi, sid)).toMatchObject({ _tag: 'SessionNotFound', id: sid })
    }),
  ))

test('Run を始める前に古い Agent Sandbox を確かめている間は、Run の ID を見せず、断った開始は Run を作らない', () =>
  kurumiTest(
    (t) =>
      Effect.gen(function* () {
        const { kurumi } = yield* t.open()
        const { sid, run } = yield* finishedSession(kurumi, t.sandbox, 0)
        t.sandbox.leftover(sid)
        expect(yield* refused(kurumi, sid)).toMatchObject({ _tag: 'SessionBusy', id: sid })
        expect((yield* kurumi.listRuns).map((r) => r.id)).toEqual([run.id])

        t.sandbox.leftover(sid, true)
        const hold = t.sandbox.holdClear()
        const starting = yield* Effect.forkChild(kurumi.sendMessage({ text: 'hi', sessionId: sid }))
        yield* hold.arrived
        expect((yield* kurumi.listSessions()).flatMap((x) => x.runningRunId ?? [])).toEqual([])
        expect((yield* kurumi.listRuns).map((r) => r.id)).toEqual([run.id])
        hold.release()
        const next = yield* Fiber.join(starting)
        expect(yield* kurumi.getRun(runIdOf(next))).toMatchObject({ sessionId: sid })
      }),
    { expectWarnings: ['could not confirm the old agent sandbox'] },
  ))

test('途中で切られた要求と、ファイルの操作で失敗した削除は、Session を塞いだままにしない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi, home } = yield* t.open()
      const { sid } = yield* finishedSession(kurumi, t.sandbox, 0)

      const hold = t.sandbox.holdClear()
      const removing = yield* Effect.forkChild(kurumi.removeSession(sid))
      yield* hold.arrived
      yield* Fiber.interrupt(removing)
      hold.release()
      yield* finishedSession(kurumi, t.sandbox, 1, sid)

      // root でも書けないよう、Host が消す Session を移す `tmp/` をファイルに替える
      const tmp = join(home, 'tmp')
      rmSync(tmp, { recursive: true, force: true })
      writeFileSync(tmp, '')
      const failed = yield* Effect.exit(kurumi.removeSession(sid))
      expect(Exit.isFailure(failed)).toBe(true)
      expect(JSON.stringify(failed)).not.toContain('SessionBusy')
      rmSync(tmp)
      mkdirSync(tmp)
      expect(yield* kurumi.sendMessage({ text: 'hi', sessionId: sid })).toMatchObject({
        sessionId: sid,
      })
    }),
  ))

test('前の Run が残した resume は、同じ Session の次の Run の準備に渡り、最初の Run と別の Session の Run には渡らない', () =>
  kurumiTest((t) =>
    Effect.gen(function* () {
      const { kurumi } = yield* t.open()
      const first = yield* kurumi.sendMessage({ text: 'hi' })
      const firstAgent = yield* t.sandbox.run(0)
      expect((yield* firstAgent.setup).resume).toBeUndefined()
      firstAgent.resume('conversation-1')
      firstAgent.read()
      firstAgent.answer('hello')
      yield* finishedRun(kurumi, runIdOf(first))

      const second = yield* kurumi.sendMessage({ text: 'again', sessionId: first.sessionId })
      const secondAgent = yield* t.sandbox.run(1)
      expect((yield* secondAgent.setup).resume).toBe('conversation-1')
      secondAgent.read()
      secondAgent.answer('hello')
      yield* finishedRun(kurumi, runIdOf(second))

      const other = yield* kurumi.sendMessage({ text: 'elsewhere' })
      expect(other.sessionId).not.toBe(first.sessionId)
      const otherAgent = yield* t.sandbox.run(2)
      expect((yield* otherAgent.setup).resume).toBeUndefined()
      otherAgent.read()
      otherAgent.answer('hello')
      yield* finishedRun(kurumi, runIdOf(other))
    }),
  ))
