import { expect, test } from 'bun:test'

import { ScheduleNotFound } from '@kurumi/host-api'
import { Effect } from 'effect'

import { makeRunTags, runTagHeader, serveInternalApi } from './internal-api.ts'
import type { ScheduleOperations } from './schedules/schedules.ts'

const missing = (id: string) => Effect.fail(new ScheduleNotFound({ id }))

const added: unknown[] = []

const operations: ScheduleOperations = {
  listSchedules: Effect.succeed([]),
  addSchedule: (input) =>
    Effect.sync(() => added.push(input)).pipe(Effect.flatMap(() => Effect.die('not called'))),
  getSchedule: missing,
  setSchedule: missing,
  pauseSchedule: missing,
  resumeSchedule: missing,
  removeSchedule: missing,
}

const withInternalApi = (
  use: (
    tags: ReturnType<typeof makeRunTags>,
    call: (method: string, path: string, tag?: string, body?: unknown) => Promise<number>,
    text: (path: string) => Promise<string>,
  ) => Promise<void>,
) => {
  const tags = makeRunTags()
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const url = yield* serveInternalApi(operations, tags)
        yield* Effect.promise(() =>
          use(
            tags,
            async (method, path, tag, body) =>
              (
                await fetch(`${url}${path}`, {
                  method,
                  headers: {
                    ...(tag === undefined ? {} : { [runTagHeader]: tag }),
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                  },
                  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                })
              ).status,
            async (path) => (await fetch(`${url}${path}`)).text(),
          ),
        )
      }),
    ),
  )
}

test('名札が無い・知らない・取り消した後の要求は 403 で断る', () =>
  withInternalApi(async (tags, call) => {
    const tag = tags.issue('all')
    expect(tag).toMatch(/^[0-9a-f]{64}$/)
    expect(tags.issue('all')).not.toBe(tag)

    expect(await call('GET', '/api/schedules', tag)).toBe(200)
    tags.revoke(tag)
    expect(await call('GET', '/api/schedules', tag)).toBe(403)
    expect(await call('GET', '/api/schedules', 'f'.repeat(64))).toBe(403)
    expect(await call('GET', '/api/schedules')).toBe(403)
    expect(await call('DELETE', '/api/schedules/x', tag)).toBe(403)
  }))

test('名札を付けない要求には、名札が無いことを理由に答える', () =>
  withInternalApi(async (_, __, text) => {
    expect(await text('/api/schedules')).toBe('The request carries no Run tag.')
  }))

test('cron と maxLatenessMs を持つ Schedule の登録は、そのまま Schedule の操作に届く', () =>
  withInternalApi(async (tags, call) => {
    const schedule = {
      name: 'weekly',
      prompt: 'check the pull requests',
      rule: { kind: 'cron', expression: '0 9 * * 1', timeZone: 'Asia/Tokyo' },
      maxLatenessMs: 600_000,
    }
    await call('POST', '/api/schedules', tags.issue('all'), schedule)
    expect(added).toEqual([schedule])
  }))

test('read の名札は GET だけを通し、all の名札は Schedule の操作の処理まで届く', () =>
  withInternalApi(async (tags, call) => {
    const [read, all] = [tags.issue('read'), tags.issue('all')]
    expect(await call('GET', '/api/schedules', read)).toBe(200)
    expect(await call('GET', '/api/schedules/x', read)).toBe(404)
    for (const [method, path] of [
      ['POST', '/api/schedules'],
      ['PATCH', '/api/schedules/x'],
      ['POST', '/api/schedules/x/pause'],
      ['POST', '/api/schedules/x/resume'],
      ['DELETE', '/api/schedules/x'],
      ['HEAD', '/api/schedules'],
      ['PUT', '/api/schedules/x'],
    ] as const)
      expect([method, path, await call(method, path, read)]).toEqual([method, path, 403])
    expect(await call('DELETE', '/api/schedules/x', all)).toBe(404)
  }))

test('内部 API には Schedule の操作しか無く、all の名札でも、ほかの操作には届かない', () =>
  withInternalApi(async (tags, call) => {
    const all = tags.issue('all')
    for (const [method, path] of [
      ['GET', '/api/connections'],
      ['POST', '/api/connections'],
      ['DELETE', '/api/connections/anthropic'],
      ['GET', '/api/actions'],
      ['DELETE', '/api/sessions/x'],
      ['POST', '/api/runs/x/cancel'],
      ['GET', '/api/sessions'],
      ['GET', '/api/runs'],
      ['POST', '/api/messages'],
      ['GET', '/api/status'],
      ['GET', '/schedules'],
    ] as const)
      expect([method, path, await call(method, path, all)]).toEqual([method, path, 404])
  }))
