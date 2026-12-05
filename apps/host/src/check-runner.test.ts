import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CheckJob } from '@kurumi/agent-runtime/check-verdict'
import { makeConnectors } from '@kurumi/agent-runtime/connectors'
import { fakeConnectorSandbox } from '@kurumi/agent-runtime/testing/fake-connector-sandbox'
import type { Connection } from '@kurumi/connections/model'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import { fakeUpstream, memoryPorts } from '@kurumi/credential-gateway/testing'
import { Effect, Exit, Scope } from 'effect'

import { makeCheckRunner } from './check-runner.ts'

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

const mcpOnly: Connection = {
  ...connection,
  id: 'c2',
  name: 'docs',
  routes: {
    mcp: {
      url: { host: 'api.example.test', port: 443, path: '/mcp' },
      protocol: '2025-11-25',
      tools: {},
    },
  },
}

const dir = mkdtempSync(join(tmpdir(), 'kurumi-check-runner-test-'))
const scope = Scope.makeUnsafe()
// 並べた 2 つ目の要求が、1 つ目の答えより先に Connector Sandbox から出るよう、/slow は答えを遅らせる
const upstream = fakeUpstream((req) =>
  req.path === '/down'
    ? new Response('', { status: 503 })
    : req.path === '/limited'
      ? new Response('', { status: 429 })
      : req.path === '/hangup'
        ? 'hangup'
        : req.path === '/slow'
          ? Bun.sleep(200).then(() => Response.json({ ok: true }))
          : Response.json({ ok: true }),
)

const ports = memoryPorts({
  connections: [connection, mcpOnly],
  credentials: { c1: { value: 'secret' }, c2: { value: 'secret' } },
  assignments: [
    { agent: 'a', connectionId: 'c1' },
    { agent: 'a', connectionId: 'c2' },
  ],
})
const sandbox = fakeConnectorSandbox(() => ({ actions: {} }))
let timeoutMs = 5_000
let lookupDelayMs = 0
let pinned = true
let run: (job: CheckJob) => Promise<unknown>
let revoked: string[] = []

beforeAll(async () => {
  const ca = await Effect.runPromise(ensureCa(join(dir, 'pki')))
  const gateway = await Effect.runPromise(
    startCredentialGateway({
      port: 0,
      ca,
      ports,
      upstreams: { 'api.example.test:443': upstream.origin },
      callTimeoutMs: 400,
      log: (entry) => {
        if (entry.kind === 'revoke') revoked.push('revoked')
      },
    }).pipe(Scope.provide(scope)),
  )
  const connectors = makeConnectors(sandbox, { readyMs: 5_000, computeMs: 5_000 })
  run = (job) =>
    makeCheckRunner({
      gateway,
      connectors,
      assigned: async (agent, name) => {
        await Bun.sleep(lookupDelayMs)
        return [...ports.state.connections.values()].find(
          (c) =>
            c.name === name &&
            ports.state.assignments.some((a) => a.agent === agent && a.connectionId === c.id),
        )
      },
      verifyPin: () => {
        if (!pinned) throw new Error('the tree does not match its pin')
      },
      timeoutMs,
    })(job)
})

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  upstream.stop()
  rmSync(dir, { recursive: true, force: true })
})

const pristine = structuredClone([...ports.state.assignments])
beforeEach(() => {
  upstream.requests.length = 0
  ports.seen.length = 0
  ports.state.assignments.splice(0, ports.state.assignments.length, ...structuredClone(pristine))
  timeoutMs = 5_000
  lookupDelayMs = 0
  pinned = true
  revoked = []
})

const at = (path: string, method = 'GET') =>
  JSON.stringify({ target: 'api', method, path, headers: {} })
const job = (script: string, over: Partial<CheckJob> = {}): CheckJob => ({
  owner: { kind: 'occurrence', occurrenceId: 11 },
  agent: 'a',
  connection: 'gh',
  script,
  input: { now: '2026-12-04T00:01:00.000Z', since: '2026-12-04T00:00:00.000Z', state: null },
  ...over,
})
const failure = (kind: string, rest: object = {}) => ({
  kind: 'failed',
  failure: { kind, ...rest },
})

const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10)
  if (!ok()) throw new Error(`timed out: ${what}`)
}

const tries = (path: string) => `try { await request(${at(path)}) } catch (e) {}`
const catches = (path: string) => `${tries(path)} return { wake: false }`
const trial = (script: string) => job(script, { owner: { kind: 'trial', turnId: 5 } })

describe('check runner', () => {
  test('a script that returns { wake: false } is quiet, and reads input', async () => {
    expect(
      await run(job('if (input.since < "2026") return { wake: true }; return { wake: false }')),
    ).toEqual({
      kind: 'quiet',
    })
  })

  test('a script that returns { wake: true, note } wakes with the note', async () => {
    const out = await run(
      job(
        `const r = await request(${at('x')}); return { wake: true, note: r.body + ' since ' + input.since }`,
      ),
    )
    expect(out).toEqual({ kind: 'wake', note: '{"ok":true} since 2026-12-04T00:00:00.000Z' })
    expect(ports.seen[0]?.entry).toMatchObject({ occurrenceId: 11, method: 'GET', path: '/x' })
    expect(ports.seen[0]?.entry.turnId).toBeUndefined()
    expect(ports.seen[0]?.entry.labels).toEqual({ connector: 'github', action: 'wake-check' })
  })

  test('revokes its token and discards the sandbox when it is done', async () => {
    await run(job('return { wake: false }'))
    expect(revoked).toEqual(['revoked'])
    await until('the sandbox is gone', () => sandbox.alive() === 0)
  })

  describe('the host sees the facts before the value of the script', () => {
    test('a refused request fails the check even when the script catches it', async () => {
      ports.state.assignments.splice(0, 1, {
        agent: 'a',
        connectionId: 'c1',
        defaultDecision: 'deny',
      })
      expect(await run(job(catches('x')))).toEqual(failure('refused', { refusal: 'denied' }))
    })

    test('an unknown result fails the check even when the script catches it', async () => {
      expect(await run(job(catches('hangup')))).toEqual(failure('unknown'))
    })

    test.each([
      ['down', 503],
      ['limited', 429],
    ])(
      'an upstream %s (%d) fails the check even when the script ignores it',
      async (path, status) => {
        expect(await run(job(catches(path)))).toEqual(failure('upstream', { status }))
      },
    )

    test('a 404 is not a failure', async () => {
      expect(await run(job(catches('x')))).toEqual({ kind: 'quiet' })
    })

    test('a refusal wins over an upstream failure', async () => {
      ports.state.assignments.splice(0, 1, {
        agent: 'a',
        connectionId: 'c1',
        rules: [{ decision: 'allow', method: 'GET', path: '/down' }],
        defaultDecision: 'deny',
      })
      const script = `try { await request(${at('down')}) } catch (e) {} try { await request(${at('x')}) } catch (e) {} return { wake: false }`
      expect(await run(job(script))).toEqual(failure('refused', { refusal: 'denied' }))
    })
  })

  describe('the value of the script', () => {
    test.each([
      ['no return', 'const a = 1'],
      ['undefined', 'return undefined'],
      ['a string', "return 'wake'"],
      ['a key it does not know', 'return { wake: false, why: 1 }'],
      ['wake that is not a boolean', "return { wake: 'yes' }"],
      ['a note that is not a string', 'return { wake: true, note: 1 }'],
      ['a note over 4 KiB', "return { wake: true, note: 'あ'.repeat(1366) }"],
    ])('%s is a bad result', async (_name, script) => {
      expect(await run(job(script))).toEqual(failure('bad-result'))
    })

    test('a state over 4 KiB serialized is a bad result, and one of exactly 4 KiB is accepted', async () => {
      expect(await run(job("return { wake: false, state: 'a'.repeat(4095) }"))).toEqual(
        failure('bad-result'),
      )
      expect(await run(job("return { wake: false, state: 'a'.repeat(4094) }"))).toEqual({
        kind: 'quiet',
        state: 'a'.repeat(4094),
      })
    })

    test('a state is passed through on both variants, null stays null, and no state stays absent', async () => {
      expect(await run(job('return { wake: true, state: { n: [1, null, true] } }'))).toEqual({
        kind: 'wake',
        state: { n: [1, null, true] },
      })
      expect(await run(job('return { wake: false, state: null }'))).toEqual({
        kind: 'quiet',
        state: null,
      })
      expect(await run(job('return { wake: false }'))).toEqual({ kind: 'quiet' })
    })

    test('the script reads the state it was given as input.state', async () => {
      const out = await run(
        job('return { wake: false, state: input.state.n + 1 }', {
          input: { now: 'n', since: 's', state: { n: 41 } },
        }),
      )
      expect(out).toEqual({ kind: 'quiet', state: 42 })
    })

    test('a note of exactly 4 KiB is accepted', async () => {
      const out = await run(job("return { wake: true, note: 'a'.repeat(4096) }"))
      expect(out).toMatchObject({ kind: 'wake' })
    })

    test('a thrown script fails with the first line of its message, cut to 200 characters', async () => {
      expect(await run(job("throw new Error('x'.repeat(300) + '\\nsecond line')"))).toEqual(
        failure('threw', { message: 'x'.repeat(200) }),
      )
    })

    test('two requests at once discard the sandbox', async () => {
      const script = `await Promise.all([request(${at('slow')}), request(${at('slow')})]); return { wake: false }`
      expect(await run(job(script))).toEqual(failure('sandbox-failed'))
      await until('the sandbox is gone', () => sandbox.alive() === 0)
    })
  })

  test('a check over the time limit fails, and its sandbox is killed', async () => {
    timeoutMs = 300
    expect(await run(job('await new Promise(() => {}); return { wake: false }'))).toEqual(
      failure('timeout'),
    )
    await until('the sandbox is gone', () => sandbox.alive() === 0)
    expect(revoked).toEqual(['revoked'])
  })

  test('the time limit covers the lookup of the Connection: past it, no sandbox starts', async () => {
    timeoutMs = 150
    lookupDelayMs = 300
    const before = sandbox.started.length
    expect(await run(job('return { wake: false }'))).toEqual(failure('timeout'))
    expect(sandbox.started).toHaveLength(before)
    expect(revoked).toEqual(['revoked'])
  })

  describe('the Connection', () => {
    test('one that is not assigned to the Agent fails as unassigned', async () => {
      expect(await run(job('return { wake: false }', { agent: 'other' }))).toEqual(
        failure('unassigned'),
      )
      expect(await run(job('return { wake: false }', { connection: 'nobody' }))).toEqual(
        failure('unassigned'),
      )
    })

    test('one with no Connector route fails as no-connector, and no sandbox starts', async () => {
      const before = sandbox.started.length
      expect(await run(job('return { wake: false }', { connection: 'docs' }))).toEqual(
        failure('no-connector'),
      )
      expect(sandbox.started).toHaveLength(before)
    })

    test('a tree that does not match its pin fails as sandbox-failed', async () => {
      pinned = false
      expect(await run(job('return { wake: false }'))).toEqual(failure('sandbox-failed'))
    })
  })

  describe('a trial', () => {
    test('records under the registering turn, sends a GET, and refuses a POST without sending it', async () => {
      const script = `await request(${at('x')}); await request(${at('issues', 'POST')}); return { wake: false }`
      expect(await run(trial(script))).toEqual(failure('refused', { refusal: 'trial-write' }))
      expect(upstream.requests.map((r) => r.method)).toEqual(['GET'])
      expect(ports.seen.map((r) => [r.entry.turnId, r.entry.occurrenceId, r.entry.method])).toEqual(
        [
          [5, undefined, 'GET'],
          [5, undefined, 'POST'],
        ],
      )
    })

    test.each([
      ['an upstream 503', 'down', failure('upstream', { status: 503 })],
      ['an upstream 429', 'limited', failure('upstream', { status: 429 })],
      ['an unknown result', 'hangup', failure('unknown')],
    ])('a read with %s before the first write is not verified', async (_name, path, expected) => {
      const script = `${tries(path)} await request(${at('issues', 'POST')}); return { wake: false }`
      expect(await run(trial(script))).toEqual(expected)
      expect(upstream.requests.map((r) => r.method)).toEqual(['GET'])
    })

    test('a refused read before the first write is not verified', async () => {
      ports.state.assignments.splice(0, 1, {
        agent: 'a',
        connectionId: 'c1',
        rules: [{ decision: 'allow', method: 'POST', path: '/issues' }],
        defaultDecision: 'deny',
      })
      const script = `${tries('x')} await request(${at('issues', 'POST')}); return { wake: false }`
      expect(await run(trial(script))).toEqual(failure('refused', { refusal: 'denied' }))
      expect(upstream.requests).toEqual([])
    })

    test('ends at the first refused write: it returns at once and later requests never reach the gateway', async () => {
      timeoutMs = 3_000
      const script = `try { await request(${at('issues', 'POST')}) } catch (e) {} ${tries('cleanup')} await new Promise(() => {})`
      const started = Date.now()
      expect(await run(trial(script))).toEqual(failure('refused', { refusal: 'trial-write' }))
      expect(Date.now() - started).toBeLessThan(2_000)
      expect(ports.seen.map((r) => r.entry.method)).toEqual(['POST'])
      expect(upstream.requests).toEqual([])
      await until('the sandbox is gone', () => sandbox.alive() === 0)
      expect(revoked).toEqual(['revoked'])
    })

    test('a script that ends before any write is quiet or wakes', async () => {
      expect(await run(trial(`await request(${at('x')}); return { wake: true }`))).toEqual({
        kind: 'wake',
      })
    })

    test('does not share a sandbox with the occurrence of another registration', async () => {
      const before = sandbox.started.length
      await run(trial('return { wake: false }'))
      await run(trial('return { wake: false }'))
      expect(sandbox.started.length - before).toBe(2)
    })
  })
})
