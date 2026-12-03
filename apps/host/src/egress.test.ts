import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { addAssignment } from '@kurumi/settings/assignment'
import { addEgressHost, egress, removeEgressHost, setEgress } from '@kurumi/settings/egress'
import { settingsMigrations } from '@kurumi/settings/migrations'
import { type I, SettingsDb, ensureAgent, listAgents } from '@kurumi/settings/store'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { Effect } from 'effect'

import { harness } from './cli-harness.ts'

const run = <A, E>(body: I<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* migrate(yield* Drizzle.makeWithDefaults(), settingsMigrations)
      return yield* body.pipe(Effect.provide(SettingsDb.layer))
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

  test('show は Agent ごとの方針を出し、開けた Agent には絞っていないと添え、保証の外を書く', async () => {
    await h.run(['migrate'])
    await h.run(['agent', 'set', '--agent', 'work'])
    expect((await h.run(['show'])).out).not.toContain('egress: open')
    const set = await h.run(['egress', 'set', '--agent', 'work', '--policy', 'open'])
    expect(set.code).toBe(0)
    expect(set.out).toContain('does not fully prevent exfiltration')
    expect(set.out).toContain('Web search is not restricted')
    await h.run(['egress', 'allow', '--host', 'Files.Example.test'])

    const shown = (await h.run(['show'])).out
    expect(shown).toContain(
      'egress: open (traffic that does not use a Connection is not restricted)',
    )
    expect(shown).toContain('  egress: restricted\n  egress host: files.example.test')
    expect(shown).toContain('outside this guarantee')

    const host = ['--host', 'files.example.test']
    expect((await h.run(['egress', 'disallow', ...host])).code).toBe(0)
    expect((await h.run(['egress', 'disallow', ...host])).code).toBe(1)
    expect((await h.run(['egress', 'allow', '--host', 'a.test:443'])).code).toBe(1)
    expect((await h.run(['egress', 'allow', '--host', 'a..test'])).code).toBe(1)
    expect((await h.run(['egress', 'allow', '--agent', 'nope', '--host', 'a.test'])).code).toBe(1)
  })
})
