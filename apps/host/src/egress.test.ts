import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { addAssignment } from '@kurumi/instance/assignment'
import { addEgressHost, egress, removeEgressHost, setEgress } from '@kurumi/instance/egress'
import { instanceMigrations } from '@kurumi/instance/migrations'
import { type I, InstanceDb, ensureAgent, listAgents } from '@kurumi/instance/store'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { Effect } from 'effect'

import { harness } from './cli-harness.ts'

const run = <A, E>(body: I<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* migrate(yield* Drizzle.makeWithDefaults(), instanceMigrations)
      return yield* body.pipe(Effect.provide(InstanceDb.layer))
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

const api = { host: 'api.example.test', port: 443 }

describe('Egress Policy の判断', () => {
  test('新しい Agent は絞られ、CLI の Route の宛先と足したホストだけが通る', () =>
    run(
      Effect.gen(function* () {
        yield* ensureAgent('a')
        yield* ensureAgent('b')
        expect((yield* listAgents).map((a) => a.egress)).toEqual(['restricted', 'restricted'])
        expect(yield* egress('a', api)).toBe('deny')

        yield* addAssignment({
          agent: 'a',
          connectionId: 'c1',
          defaultDecision: 'allow',
          cli: [api],
        })
        expect(yield* egress('a', api)).toBe('allow')
        expect(yield* egress('a', { ...api, port: 8443 })).toBe('deny')
        expect(yield* egress('b', api)).toBe('deny')

        yield* addEgressHost('a', 'files.example.test')
        yield* addEgressHost('a', 'files.example.test')
        expect(yield* egress('a', { host: 'files.example.test', port: 8080 })).toBe('allow')
        expect(yield* egress('b', { host: 'files.example.test', port: 443 })).toBe('deny')

        expect(yield* removeEgressHost('a', 'files.example.test')).toBe(true)
        expect(yield* removeEgressHost('a', 'files.example.test')).toBe(false)
        expect(yield* egress('a', { host: 'files.example.test', port: 443 })).toBe('deny')
      }),
    ))

  test('開けた Agent はどこでも通し、絞り直すと戻る。知らない Agent は断る', () =>
    run(
      Effect.gen(function* () {
        yield* ensureAgent('a')
        yield* setEgress('a', 'open')
        expect(yield* egress('a', { host: 'anything.example.test', port: 1 })).toBe('allow')
        yield* setEgress('a', 'restricted')
        expect(yield* egress('a', api)).toBe('deny')
        expect(yield* egress('ghost', api)).toBe('deny')
      }),
    ))
})

describe('egress の命令', () => {
  let h: ReturnType<typeof harness>
  beforeEach(() => void (h = harness()))
  afterEach(() => h.cleanup())

  test('instance show は Agent ごとの方針を出し、開けた Agent には絞っていないと添え、保証の外を書く', async () => {
    await h.run(['instance', 'create', 'dev'])
    await h.run(['agent', 'set', 'dev', '--agent', 'work'])
    expect((await h.run(['instance', 'show', 'dev'])).out).not.toContain('egress: open')
    const set = await h.run(['egress', 'set', 'dev', '--agent', 'work', '--policy', 'open'])
    expect(set.code).toBe(0)
    expect(set.out).toContain('does not fully prevent exfiltration')
    expect(set.out).toContain('Web search is not restricted')
    await h.run(['egress', 'allow', 'dev', '--host', 'Files.Example.test'])

    const shown = (await h.run(['instance', 'show', 'dev'])).out
    expect(shown).toContain(
      'egress: open (traffic that does not use a Connection is not restricted)',
    )
    expect(shown).toContain('  egress: restricted\n  egress host: files.example.test')
    expect(shown).toContain('outside this guarantee')

    const host = ['--host', 'files.example.test']
    expect((await h.run(['egress', 'disallow', 'dev', ...host])).code).toBe(0)
    expect((await h.run(['egress', 'disallow', 'dev', ...host])).code).toBe(1)
    expect((await h.run(['egress', 'allow', 'dev', '--host', 'a.test:443'])).code).toBe(1)
    expect((await h.run(['egress', 'allow', 'dev', '--host', 'a..test'])).code).toBe(1)
    expect(
      (await h.run(['egress', 'allow', 'dev', '--agent', 'nope', '--host', 'a.test'])).code,
    ).toBe(1)
  })

  test('instance create --from は Egress Policy を写さず、写した Agent も絞る', async () => {
    await h.run(['instance', 'create', 'src'])
    await h.run(['egress', 'set', 'src', '--policy', 'open'])
    await h.run(['egress', 'allow', 'src', '--host', 'files.example.test'])
    expect((await h.run(['instance', 'create', 'copy', '--from', 'src'])).code).toBe(0)
    const shown = (await h.run(['instance', 'show', 'copy'])).out
    expect(shown).toContain('  egress: restricted')
    expect(shown).not.toContain('egress host')
    expect((await h.run(['instance', 'show', 'src'])).out).toContain('  egress: open')
  })
})
