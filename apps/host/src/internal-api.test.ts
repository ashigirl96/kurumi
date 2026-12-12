import { expect, test } from 'bun:test'

import { ScheduleNotFound } from '@kurumi/host-api'
import { Effect } from 'effect'

import {
  makeRunTags,
  RemarkNotRecorded,
  type RemarkOperations,
  runTagHeader,
  serveInternalApi,
} from './internal-api.ts'
import type { ScheduleOperations } from './schedules/schedules.ts'

const missing = (id: string) => Effect.fail(new ScheduleNotFound({ id }))

const added: unknown[] = []

/** Schedule の操作が受けた `agentId`。名札の Agent が引数に届いたかを見る */
const scoped: (readonly [string, string | undefined])[] = []

const remarks: unknown[] = []

const operations: ScheduleOperations & RemarkOperations = {
  sendRemark: (access, text) =>
    text === 'fail'
      ? Effect.fail(new RemarkNotRecorded({ message: 'database is locked' }))
      : Effect.sync(() => {
          remarks.push({ runId: access.runId, sessionId: access.sessionId, text })
          return { _tag: 'remark', id: 'rm', runId: access.runId, createdAt: 0, text } as const
        }),
  listSchedules: (agentId) =>
    Effect.sync(() => void scoped.push(['list', agentId])).pipe(Effect.as([])),
  addSchedule: (input, agentId) =>
    Effect.sync(() => (added.push(input), scoped.push(['add', agentId]))).pipe(
      Effect.flatMap(() => Effect.die('not called')),
    ),
  getSchedule: (id, agentId) => (scoped.push(['get', agentId]), missing(id)),
  setSchedule: (id, _, agentId) => (scoped.push(['set', agentId]), missing(id)),
  pauseSchedule: (id, agentId) => (scoped.push(['pause', agentId]), missing(id)),
  resumeSchedule: (id, agentId) => (scoped.push(['resume', agentId]), missing(id)),
  removeSchedule: (id, agentId) => (scoped.push(['remove', agentId]), missing(id)),
}

const user = { runId: 'r1', sessionId: 's1', agentId: 'a1', origin: 'user' } as const
const occurrenceRun = {
  runId: 'r2',
  sessionId: 's2',
  agentId: 'a2',
  origin: 'occurrence',
} as const

const withInternalApi = (
  use: (
    tags: ReturnType<typeof makeRunTags>,
    call: (method: string, path: string, tag?: string, body?: unknown) => Promise<number>,
    text: (path: string, init?: { method: string; tag: string; body?: unknown }) => Promise<string>,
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
            async (path, init) =>
              (
                await fetch(`${url}${path}`, {
                  method: init?.method ?? 'GET',
                  headers: init === undefined ? {} : { [runTagHeader]: init.tag },
                  ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
                })
              ).text(),
          ),
        )
      }),
    ),
  )
}

test('名札が無い・知らない・取り消した後の要求は 403 で断る', () =>
  withInternalApi(async (tags, call) => {
    const tag = tags.issue(user)
    expect(tag).toMatch(/^[0-9a-f]{64}$/)
    expect(tags.issue(user)).not.toBe(tag)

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
    const weekly = {
      name: 'weekly',
      prompt: 'check the pull requests',
      rule: { kind: 'cron', expression: '0 9 * * 1', timeZone: 'Asia/Tokyo' },
      maxLatenessMs: 600_000,
    }
    await call('POST', '/api/schedules', tags.issue(user), weekly)
    expect(added).toEqual([weekly])
  }))

test('名札は、Run と Session と Agent と、Request の出どころから決まる許す操作の一覧を持つ', () =>
  withInternalApi(async (tags) => {
    expect(tags.accessOf(tags.issue(user))).toEqual({
      runId: 'r1',
      sessionId: 's1',
      agentId: 'a1',
      operations: [
        'schedules.list',
        'schedules.add',
        'schedules.get',
        'schedules.set',
        'schedules.pause',
        'schedules.resume',
        'schedules.remove',
        'messages.send',
      ],
    })
    expect(tags.accessOf(tags.issue(occurrenceRun))).toEqual({
      runId: 'r2',
      sessionId: 's2',
      agentId: 'a2',
      operations: ['schedules.list', 'schedules.get', 'messages.send'],
    })
    expect(tags.accessOf(undefined)).toBeUndefined()
  }))

test('Occurrence の Run は Schedule の一覧と取得だけを呼べ、ほかの Schedule の操作は理由を付けて 403 で断る', () =>
  withInternalApi(async (tags, call, text) => {
    const [occurrence, mine] = [tags.issue(occurrenceRun), tags.issue(user)]
    expect(await call('GET', '/api/schedules', occurrence)).toBe(200)
    expect(await call('GET', '/api/schedules/x', occurrence)).toBe(404)
    for (const [method, path] of [
      ['POST', '/api/schedules'],
      ['PATCH', '/api/schedules/x'],
      ['POST', '/api/schedules/x/pause'],
      ['POST', '/api/schedules/x/resume'],
      ['DELETE', '/api/schedules/x'],
    ] as const)
      expect([method, path, await call(method, path, occurrence)]).toEqual([method, path, 403])
    expect(await text('/api/schedules/x', { method: 'DELETE', tag: occurrence })).toBe(
      'This Run may not call schedules.remove. It may call schedules.list, schedules.get, messages.send.',
    )
    expect(await call('DELETE', '/api/schedules/x', mine)).toBe(404)
  }))

test('内部 API に無い操作は一覧に無いので、どの Run にも理由を付けて 403 で断る', () =>
  withInternalApi(async (tags, call, text) => {
    for (const tag of [tags.issue(user), tags.issue(occurrenceRun)])
      for (const [method, path] of [
        ['GET', '/api/connections'],
        ['POST', '/api/connections'],
        ['DELETE', '/api/connections/anthropic'],
        ['GET', '/api/actions'],
        ['DELETE', '/api/sessions/x'],
        ['POST', '/api/runs/x/cancel'],
        ['GET', '/api/sessions'],
        ['GET', '/api/runs'],
        ['GET', '/api/messages/x'],
        ['GET', '/api/status'],
        ['GET', '/schedules'],
        ['HEAD', '/api/schedules'],
        ['PUT', '/api/schedules/x'],
        ['GET', '/api/schedules/x/y'],
      ] as const)
        expect([method, path, await call(method, path, tag)]).toEqual([method, path, 403])
    expect(await text('/api/connections', { method: 'GET', tag: tags.issue(user) })).toBe(
      'GET /api/connections is not an operation of the Internal API.',
    )
  }))

test('Remark は名札の Run と Session に宛て、空の文と宛先らしい欄は断り、記録できなければ理由を返す', () =>
  withInternalApi(async (tags, call, text) => {
    const tag = tags.issue(occurrenceRun)
    expect(await call('POST', '/api/messages', tag, { text: 'half way' })).toBe(201)
    expect(remarks).toEqual([{ runId: 'r2', sessionId: 's2', text: 'half way' }])
    expect(await call('POST', '/api/messages', tag, { text: '' })).toBe(400)
    expect(await call('POST', '/api/messages', tag, { text: 'x', sessionId: 's1' })).toBe(400)
    expect(remarks).toHaveLength(1)
    expect(await call('POST', '/api/messages', tag, { text: 'fail' })).toBe(500)
    expect(
      JSON.parse(await text('/api/messages', { method: 'POST', tag, body: { text: 'fail' } })),
    ).toEqual({ _tag: 'RemarkNotRecorded', message: 'database is locked' })
  }))

test('Schedule の操作は、どれも名札の Agent の id を引数に受け、呼び手が別の Agent を名乗る欄は持たない', () =>
  withInternalApi(async (tags, call) => {
    scoped.length = 0
    const mine = tags.issue({ ...user, agentId: 'agent-a' })
    const theirs = tags.issue({ ...user, agentId: 'agent-b' })
    const schedule = { name: 'n', prompt: 'p', rule: { kind: 'once', at: '2099-01-01T00:00:00Z' } }
    for (const tag of [mine, theirs]) {
      await call('GET', '/api/schedules', tag)
      await call('POST', '/api/schedules', tag, schedule)
      await call('GET', '/api/schedules/x', tag)
      await call('PATCH', '/api/schedules/x', tag, { name: 'm' })
      await call('POST', '/api/schedules/x/pause', tag)
      await call('POST', '/api/schedules/x/resume', tag)
      await call('DELETE', '/api/schedules/x', tag)
    }
    const ops = ['list', 'add', 'get', 'set', 'pause', 'resume', 'remove']
    expect(scoped).toEqual([
      ...ops.map((op) => [op, 'agent-a'] as const),
      ...ops.map((op) => [op, 'agent-b'] as const),
    ])
    expect(await call('POST', '/api/schedules', mine, { ...schedule, agent: 'agent-b' })).toBe(400)
    expect(await call('POST', '/api/schedules', mine, { ...schedule, agentId: 'agent-b' })).toBe(
      400,
    )
  }))
