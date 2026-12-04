import { afterAll, beforeEach, describe, expect, test } from 'bun:test'

import type { Connection } from '@kurumi/connections/model'
import { type Duration, Effect, Fiber } from 'effect'

import { type ApprovalView, makeApprovals } from './approvals.ts'
import { parseConnector } from './connector-call.ts'
import { handle } from './pipeline.ts'
import type { ApprovalResult, Outcome, PendingApproval, Submission, TurnRef } from './request.ts'
import { makeSend } from './send.ts'
import { fakeUpstream, memoryPorts } from './testing.ts'

const secret = 'SECRET-VALUE-FOR-TESTS'

const connection: Connection = {
  id: 'c1',
  name: 'gh',
  service: 'api.example.test',
  account: null,
  model: false,
  state: 'usable',
  destinations: [
    {
      host: 'api.example.test',
      port: 443,
      attach: { kind: 'header', header: 'authorization', format: 'Bearer {value}' },
    },
  ],
  routes: {
    connector: {
      connector: { name: 'github', origin: 'shipped' },
      declaration: 'x',
      targets: {
        api: {
          host: 'api.example.test',
          port: 443,
          basePath: '/',
          methods: ['GET', 'POST'],
          headers: [],
        },
      },
    },
  },
  verify: null,
}

const upstream = fakeUpstream()
afterAll(() => upstream.stop())
const send = makeSend({
  upstreams: { 'api.example.test:443': upstream.origin },
  resolve: async () => undefined,
})

const turn = (over: Partial<Omit<TurnRef, 'turnId' | 'occurrenceId'>> = {}): TurnRef => ({
  token: 't',
  turnId: 1,
  agent: 'a',
  interactive: true,
  ...over,
})

const submission = (over: Partial<Submission>, body?: string): Submission => ({
  turn: turn(),
  route: 'connector',
  connectionId: 'c1',
  parse: parseConnector({
    target: 'api',
    method: 'POST',
    path: 'repos/o/r/issues',
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body64: Buffer.from(body).toString('base64') }),
  }),
  ...over,
})
type Harness = {
  shown: PendingApproval[]
  settled: { pending: PendingApproval; result: ApprovalResult }[]
  failShow: { value: boolean }
  approvals: ReturnType<typeof makeApprovals>
  ports: ReturnType<typeof memoryPorts>
  run: (over?: Partial<Submission>, body?: string) => Promise<Outcome>
  fork: (over?: Partial<Submission>, body?: string) => Fiber.Fiber<Outcome>
}

const setup = (timeout?: Duration.Input): Harness => {
  const shown: PendingApproval[] = []
  const settled: Harness['settled'] = []
  const failShow = { value: false }
  const view: ApprovalView = {
    show: (p) =>
      failShow.value
        ? Effect.fail(new Error('Slack is down'))
        : Effect.sync(() => void shown.push(p)),
    settle: (pending, result) => Effect.sync(() => void settled.push({ pending, result })),
  }
  const approvals = makeApprovals({ view, ...(timeout && { timeout }) })
  const ports = memoryPorts({
    connections: [connection],
    credentials: { c1: { value: secret } },
    assignments: [{ agent: 'a', connectionId: 'c1', defaultDecision: 'ask' }],
    approvals: approvals.port,
  })
  const h = handle({ ports, send })
  return {
    shown,
    settled,
    failShow,
    approvals,
    ports,
    run: (over = {}, body = '{"title":"x"}') => Effect.runPromise(h(submission(over, body))),
    fork: (over = {}, body = '{"title":"x"}') => Effect.runFork(h(submission(over, body))),
  }
}

const until = async (what: string, condition: () => boolean) => {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await Bun.sleep(10)
  }
}

let h: Harness
beforeEach(() => {
  upstream.requests.length = 0
  h = setup()
})

const messageOf = (o: Outcome) => (o.kind === 'refused' ? o.refusal.message : '')
const refusalOf = (o: Outcome) => (o.kind === 'refused' ? o.refusal.kind : o.kind)

const approveAfter = async (change: () => void) => {
  const fiber = h.fork()
  await until('shown', () => h.shown.length === 1)
  change()
  await Effect.runPromise(h.approvals.answer(h.shown[0]!.id, 'approved', 'U1'))
  return Effect.runPromise(Fiber.join(fiber))
}

describe('approval request', () => {
  test('holds the request, and an approval sends the held value once with the credential', async () => {
    const fiber = h.fork()
    await until('shown', () => h.shown.length === 1)
    expect(upstream.requests).toHaveLength(0)
    const p = h.shown[0]!
    expect(p.request.body).toEqual(new TextEncoder().encode('{"title":"x"}'))
    expect(p.bodySha256).toHaveLength(64)
    expect(await Effect.runPromise(h.approvals.answer(p.id, 'approved', 'U1'))).toBe(true)
    const outcome = await Effect.runPromise(Fiber.join(fiber))
    expect(outcome.kind).toBe('sent')
    expect(upstream.requests).toHaveLength(1)
    expect(upstream.requests[0]).toMatchObject({
      method: 'POST',
      path: '/repos/o/r/issues',
      body: '{"title":"x"}',
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(h.ports.seen[0]?.sending?.by).toBe('U1')
    expect(h.ports.seen[0]?.result).toMatchObject({ outcome: 'sent', approval: 'approved' })
    expect(h.settled.map((s) => s.result.answer)).toEqual(['approved'])
  })

  test('an approval is used once, and an unknown id answers nothing', async () => {
    const fiber = h.fork()
    await until('shown', () => h.shown.length === 1)
    const id = h.shown[0]!.id
    expect(await Effect.runPromise(h.approvals.answer('nope', 'approved', 'U1'))).toBe(false)
    expect(await Effect.runPromise(h.approvals.answer(id, 'approved', 'U1'))).toBe(true)
    expect(await Effect.runPromise(h.approvals.answer(id, 'approved', 'U1'))).toBe(false)
    await Effect.runPromise(Fiber.join(fiber))
    expect(await Effect.runPromise(h.approvals.answer(id, 'approved', 'U1'))).toBe(false)
    expect(upstream.requests).toHaveLength(1)
  })

  test('a denial sends nothing and says denied, with who and when', async () => {
    const fiber = h.fork()
    await until('shown', () => h.shown.length === 1)
    await Effect.runPromise(h.approvals.answer(h.shown[0]!.id, 'denied', 'U1'))
    expect(refusalOf(await Effect.runPromise(Fiber.join(fiber)))).toBe('approval-denied')
    expect(upstream.requests).toHaveLength(0)
    expect(h.ports.seen[0]?.result).toMatchObject({
      outcome: 'refused',
      refusal: 'approval-denied',
      approval: 'denied',
      answeredBy: 'U1',
    })
    expect(h.ports.seen[0]?.result?.answeredAt).toBeInstanceOf(Date)
    expect(h.ports.seen[0]?.sending).toBeUndefined()
  })

  test('no answer in time is unanswered, which is not the same as denied', async () => {
    h = setup('100 millis')
    const outcome = await h.run()
    expect(refusalOf(outcome)).toBe('approval-unanswered')
    expect(upstream.requests).toHaveLength(0)
    expect(h.ports.seen[0]?.result).toMatchObject({
      refusal: 'approval-unanswered',
      approval: 'unanswered',
    })
    expect(h.settled[0]?.result).toEqual({ answer: 'unanswered', why: 'timeout' })
    expect(await Effect.runPromise(h.approvals.answer(h.shown[0]!.id, 'approved', 'U1'))).toBe(
      false,
    )
  })

  test('interrupting the waiting call settles the display as turn ended', async () => {
    const fiber = h.fork()
    await until('shown', () => h.shown.length === 1)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(h.settled[0]?.result).toEqual({ answer: 'unanswered', why: 'turn-ended' })
    expect(h.ports.seen[0]?.result).toMatchObject({
      refusal: 'approval-unanswered',
      approval: 'unanswered',
    })
    expect(await Effect.runPromise(h.approvals.answer(h.shown[0]!.id, 'approved', 'U1'))).toBe(
      false,
    )
    expect(upstream.requests).toHaveLength(0)
  })

  test('a call that ended while the Turn goes on settles the display with that reason', async () => {
    const fiber = h.fork({ ended: () => 'call-ended' })
    await until('shown', () => h.shown.length === 1)
    await Effect.runPromise(Fiber.interrupt(fiber))
    expect(h.settled[0]?.result).toEqual({ answer: 'unanswered', why: 'call-ended' })
  })

  test('a display that failed is not a permission', async () => {
    h.failShow.value = true
    expect(refusalOf(await h.run())).toBe('approval-required')
    expect(upstream.requests).toHaveLength(0)
    expect(h.settled).toEqual([])
  })

  test('a Turn without a conversation is refused without asking', async () => {
    expect(refusalOf(await h.run({ turn: turn({ interactive: false }) }))).toBe('approval-required')
    expect(h.shown).toEqual([])
    expect(upstream.requests).toHaveLength(0)
  })

  test('a Turn that cannot ask does not point to kurumi rule add, on any route; one that can keeps it', async () => {
    for (const route of ['connector', 'cli'] as const)
      expect(messageOf(await h.run({ turn: turn({ interactive: false }), route }))).not.toContain(
        'kurumi rule add',
      )
    h.failShow.value = true
    expect(messageOf(await h.run())).toContain('kurumi rule add')
  })

  test('a Turn without a conversation still sends what an allow decision permits', async () => {
    h.ports.state.assignments[0] = { agent: 'a', connectionId: 'c1', defaultDecision: 'allow' }
    expect((await h.run({ turn: turn({ interactive: false }) })).kind).toBe('sent')
    expect(h.shown).toEqual([])
  })

  test('tells the caller when the display is out', async () => {
    let told = 0
    const fiber = h.fork({ waiting: Effect.sync(() => void (told += 1)) })
    await until('shown', () => h.shown.length === 1)
    expect(told).toBe(1)
    await Effect.runPromise(h.approvals.answer(h.shown[0]!.id, 'denied', 'U1'))
    await Effect.runPromise(Fiber.join(fiber))
  })

  describe('after the wait, the request is checked again with the values of now', () => {
    test('a connection stopped while waiting is not sent to', async () => {
      const outcome = await approveAfter(() =>
        h.ports.state.connections.set('c1', { ...connection, state: 'stopped' }),
      )
      expect(refusalOf(outcome)).toBe('connection-stopped')
      expect(upstream.requests).toHaveLength(0)
      expect(h.ports.seen[0]?.result).toMatchObject({ approval: 'approved', answeredBy: 'U1' })
    })

    test('a Rule that denies it while waiting wins over the approval', async () => {
      const outcome = await approveAfter(() => {
        h.ports.state.assignments[0] = {
          agent: 'a',
          connectionId: 'c1',
          defaultDecision: 'ask',
          rules: [{ decision: 'deny', method: 'POST', path: '/repos/**' }],
        }
      })
      expect(refusalOf(outcome)).toBe('denied')
      expect(upstream.requests).toHaveLength(0)
    })

    test('a way of attaching that changed while waiting is not sent', async () => {
      const outcome = await approveAfter(() =>
        h.ports.state.connections.set('c1', {
          ...connection,
          destinations: [
            {
              host: 'api.example.test',
              port: 443,
              attach: { kind: 'header', header: 'x-other', format: '{value}' },
            },
          ],
        }),
      )
      expect(refusalOf(outcome)).toBe('destination')
      expect(upstream.requests).toHaveLength(0)
    })

    test('a route that no longer reaches the destination is not sent to', async () => {
      const outcome = await approveAfter(() =>
        h.ports.state.connections.set('c1', {
          ...connection,
          routes: {
            connector: {
              ...connection.routes.connector!,
              targets: {
                api: {
                  ...connection.routes.connector!.targets['api']!,
                  host: 'other.example.test',
                },
              },
            },
          },
        }),
      )
      expect(refusalOf(outcome)).toBe('destination')
      expect(upstream.requests).toHaveLength(0)
    })

    test('a request that is allowed again is not asked about twice', async () => {
      const outcome = await approveAfter(() => {
        h.ports.state.assignments[0] = { agent: 'a', connectionId: 'c1', defaultDecision: 'allow' }
      })
      expect(outcome.kind).toBe('sent')
      expect(h.shown).toHaveLength(1)
    })
  })

  test('a big body and a binary body are held whole, and the whole is sent on approval', async () => {
    const big = 'x'.repeat(300_000)
    const fiber = h.fork({}, big)
    await until('shown', () => h.shown.length === 1)
    await Effect.runPromise(h.approvals.answer(h.shown[0]!.id, 'approved', 'U1'))
    await Effect.runPromise(Fiber.join(fiber))
    expect(upstream.requests[0]?.body).toHaveLength(big.length)
  })
})
