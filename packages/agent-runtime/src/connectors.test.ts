import { describe, expect, test } from 'bun:test'

import type { ConnectorRef } from '@kurumi/connections/model'
import { Effect, Exit, Scope } from 'effect'

import { type HostReply, makeConnectors } from './connectors.ts'
import { fakeConnectorSandbox } from './testing/fake-connector-sandbox.ts'
import type { Script } from './testing/fake-connector.ts'

const github: ConnectorRef = { name: 'github', origin: 'shipped' }
const ok: HostReply = {
  kind: 'response',
  status: 200,
  headers: [],
  body64: Buffer.from('hello').toString('base64'),
}
const get = { target: 'api', method: 'GET', path: 'x', headers: {} }

const key = (connectionId = 'c1', turnId = 1) => ({
  owner: `turn:${turnId}`,
  connectionId,
  connector: github,
})

const setup = (actions: Script['actions'], limits = { readyMs: 5_000, computeMs: 5_000 }) => {
  const sandbox = fakeConnectorSandbox(() => ({ actions }))
  const connectors = makeConnectors(sandbox, limits)
  const scope = Scope.makeUnsafe()
  const call = (id: string, action: string, requests: unknown[] = [], connectionId = 'c1') =>
    connectors.call(key(connectionId), scope, { id, action, input: {} }, async (raw) => {
      requests.push(raw)
      return ok
    })
  return {
    sandbox,
    connectors,
    scope,
    call,
    key,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}

const runScript = (t: ReturnType<typeof setup>, body: string, input: unknown = {}, answerMs = 0) =>
  t.connectors.call(
    t.key(),
    t.scope,
    { id: 'run-1', script: body, input },
    async () => (await Bun.sleep(answerMs), ok),
  )

describe('connectors', () => {
  test('runs a call and gives the connector the reply Host built', async () => {
    const t = setup({ a: [{ kind: 'request', request: get }] })
    const seen: unknown[] = []
    const out = await t.call('call-1', 'a', seen)
    expect(out).toMatchObject({
      kind: 'done',
      ok: true,
      value: { replies: [{ status: 200, body: 'hello' }] },
    })
    expect(seen).toEqual([get])
    await t.close()
  })

  test('reuses one sandbox for a turn and a connection, and makes another for another connection', async () => {
    const t = setup({ a: [{ kind: 'return', value: 1 }] })
    await t.call('1', 'a')
    await t.call('2', 'a')
    expect(t.sandbox.started).toHaveLength(1)
    await t.call('3', 'a', [], 'c2')
    expect(t.sandbox.started).toHaveLength(2)
    expect(t.connectors.size).toBe(2)
    await t.close()
  })

  test('runs two first calls at once on one sandbox, one after the other', async () => {
    const t = setup({ a: [{ kind: 'request', request: get }] })
    const [a, b] = await Promise.all([t.call('1', 'a'), t.call('2', 'a')])
    expect(a.kind).toBe('done')
    expect(b.kind).toBe('done')
    expect(t.sandbox.started).toHaveLength(1)
    await t.close()
  })

  test('discards the sandbox when the turn ends, and nothing is left for the next turn', async () => {
    const t = setup({ a: [{ kind: 'return', value: 1 }] })
    await t.call('1', 'a')
    expect(t.sandbox.alive()).toBe(1)
    await t.close()
    expect(t.sandbox.alive()).toBe(0)
    expect(t.connectors.size).toBe(0)
  })

  test('reports a failed action as done, not as a broken sandbox', async () => {
    const t = setup({ a: [{ kind: 'fail', error: 'no such repo' }] })
    expect(await t.call('1', 'a')).toEqual({ kind: 'done', ok: false, error: 'no such repo' })
    expect(t.sandbox.alive()).toBe(1)
    await t.close()
  })

  describe('a broken protocol throws the sandbox away', () => {
    const violations: readonly (readonly [string, Script['actions'][string]])[] = [
      [
        'a request under a call id the host did not make',
        [{ kind: 'request-as', call: 'forged', request: get }],
      ],
      ['a line that is not JSON', [{ kind: 'raw', line: 'not json' }]],
      [
        'a line with a key it does not know',
        [{ kind: 'raw', line: '{"t":"ready","protocol":1,"extra":1}' }],
      ],
      ['a type it does not know', [{ kind: 'raw', line: '{"t":"hello"}' }]],
      ['a second ready', [{ kind: 'raw', line: '{"t":"ready","protocol":1}' }]],
      [
        'a request out of order',
        [{ kind: 'raw', line: '{"t":"request","call":"1","seq":2,"request":{}}' }],
      ],
      ['an answer nobody asked for', [{ kind: 'raw', line: '{"t":"listed","actions":[]}' }]],
    ]
    for (const [name, steps] of violations)
      test(name, async () => {
        const t = setup({ bad: steps })
        const out = await t.call('1', 'bad')
        expect(out.kind).toBe('sandbox-failed')
        expect(t.connectors.size).toBe(0)
        expect(t.sandbox.alive()).toBe(0)
        await t.close()
      })

    test('the next call makes a new sandbox, and never retries the one that did not finish', async () => {
      const t = setup({
        bad: [{ kind: 'raw', line: 'not json' }],
        good: [{ kind: 'return', value: 1 }],
      })
      expect((await t.call('1', 'bad')).kind).toBe('sandbox-failed')
      expect((await t.call('2', 'good')).kind).toBe('done')
      expect(t.sandbox.started).toHaveLength(2)
      await t.close()
    })
  })

  test('throws the sandbox away when the connector computes too long', async () => {
    const t = setup({ slow: [{ kind: 'hang' }] }, { readyMs: 5_000, computeMs: 150 })
    expect(await t.call('1', 'slow')).toMatchObject({ kind: 'sandbox-failed' })
    expect(t.sandbox.alive()).toBe(0)
    await t.close()
  })

  test('does not count the time the host spends on a request', async () => {
    const sandbox = fakeConnectorSandbox(() => ({
      actions: { a: [{ kind: 'request', request: get }] },
    }))
    const connectors = makeConnectors(sandbox, { readyMs: 5_000, computeMs: 150 })
    const scope = Scope.makeUnsafe()
    const out = await connectors.call(
      { owner: 'turn:1', connectionId: 'c1', connector: github },
      scope,
      { id: '1', action: 'a', input: {} },
      async () => (await Bun.sleep(400), ok),
    )
    expect(out.kind).toBe('done')
    await Effect.runPromise(Scope.close(scope, Exit.void))
  })

  describe('a script instead of an action', () => {
    test('reads the input and asks the host for each request', async () => {
      const t = setup({})
      const out = await runScript(
        t,
        `const a = await request(${JSON.stringify(get)}); return { since: input.since, body: a.body }`,
        { since: '2026-12-04T00:00:00.000Z' },
      )
      expect(out).toEqual({
        kind: 'done',
        ok: true,
        value: { since: '2026-12-04T00:00:00.000Z', body: 'hello' },
        files: [],
      })
      expect(t.sandbox.alive()).toBe(1)
      await t.close()
    })

    test('reports a thrown script as done, not as a broken sandbox', async () => {
      const t = setup({})
      expect(await runScript(t, `throw new Error('boom')`)).toEqual({
        kind: 'done',
        ok: false,
        error: 'boom',
      })
      expect(t.sandbox.alive()).toBe(1)
      await t.close()
    })

    test('throws the sandbox away when the script asks for two requests at once', async () => {
      const t = setup({})
      const out = await runScript(
        t,
        `await Promise.all([request(${JSON.stringify(get)}), request(${JSON.stringify(get)})]); return { wake: false }`,
        {},
        100,
      )
      expect(out.kind).toBe('sandbox-failed')
      expect(t.sandbox.alive()).toBe(0)
      await t.close()
    })

    test('an MCP sandbox refuses a script', async () => {
      const sandbox = fakeConnectorSandbox(() => ({ actions: {} }))
      const connectors = makeConnectors(sandbox, { readyMs: 5_000, computeMs: 5_000 })
      const scope = Scope.makeUnsafe()
      const out = await connectors.call(
        { owner: 'turn:1', connectionId: 'm1', connector: { name: 'mcp', origin: 'mcp' } },
        scope,
        { id: 'run-1', script: 'return { wake: true }', input: {} },
        async () => ok,
      )
      expect(out).toMatchObject({ kind: 'done', ok: false })
      await Effect.runPromise(Scope.close(scope, Exit.void))
    })
  })

  test('lists and describes the actions it has', async () => {
    const t = setup({ a: [{ kind: 'return', value: 1 }] })
    expect(await t.connectors.list(t.key(), t.scope)).toEqual([{ action: 'a', description: 'a' }])
    expect(await t.connectors.describe(t.key(), t.scope, 'a')).toMatchObject({
      action: 'a',
      output: null,
    })
    await t.close()
  })
})
