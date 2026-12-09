import { expect, test } from 'bun:test'

import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'

import { replyOf, replyToReport, resumeOf, unreadAfter } from './docker.ts'

const result = (fields: Record<string, unknown>): SDKResultMessage =>
  JSON.parse(JSON.stringify(fields))

const success = { subtype: 'success', is_error: false, result: 'done', errors: [] }

test('成功した result は ok の Reply になり、本文は result で、答えた Message は user_message_uuids の全部になる', () => {
  expect(replyOf(result({ ...success, user_message_uuids: ['a', 'b'] }))).toEqual({
    ok: true,
    error: undefined,
    text: 'done',
    answered: ['a', 'b'],
  })
})

test('user_message_uuids が無ければ user_message_uuid の 1 つが、どちらも無ければ空が、答えた Message になる', () => {
  expect(replyOf(result({ ...success, user_message_uuid: 'a' })).answered).toEqual(['a'])
  expect(replyOf(result(success)).answered).toEqual([])
})

test('error_max_turns のような subtype の失敗は、subtype を error にし、errors を改行でつないで本文にする', () => {
  expect(
    replyOf(result({ subtype: 'error_max_turns', is_error: true, errors: ['x', 'y'] })),
  ).toEqual({ ok: false, error: 'error_max_turns', text: 'x\ny', answered: [] })
})

test('is_error の success は terminal_reason を error にし、それが無ければ error とする', () => {
  expect(
    replyOf(result({ ...success, is_error: true, terminal_reason: 'blocking_limit' })),
  ).toMatchObject({
    ok: false,
    error: 'blocking_limit',
    text: 'done',
  })
  expect(replyOf(result({ ...success, is_error: true })).error).toBe('error')
})

test('停止が始まった後の error_during_execution は Reply にならず、ほかの result は止めた後でも Reply になる', () => {
  const interrupted = result({ subtype: 'error_during_execution', is_error: true, errors: [] })
  expect(replyToReport(interrupted, true)).toBeUndefined()
  expect(replyToReport(interrupted, false)).toMatchObject({
    ok: false,
    error: 'error_during_execution',
  })
  expect(replyToReport(result(success), true)).toMatchObject({ ok: true })
})

test('停止した Run は resume を持たず、そうでなければ最後の assistant の uuid を返す', () => {
  expect(resumeOf(true, 'u')).toBeUndefined()
  expect(resumeOf(false, 'u')).toBe('u')
  expect(resumeOf(false, undefined)).toBeUndefined()
})

const fromTranscript = async () => new Set(['b'])

const unread = async (spawned: boolean, sandboxGone: boolean) => [
  ...(await unreadAfter({ spawned, sandboxGone }, ['a', 'b'], fromTranscript)),
]

test('未読は、起動していなければ全部、Agent Sandbox が消えたと確かめられなければ無し、消えていれば会話記録が言うとおりになる', async () => {
  expect(await unread(false, false)).toEqual(['a', 'b'])
  expect(await unread(false, true)).toEqual(['a', 'b'])
  expect(await unread(true, false)).toEqual([])
  expect(await unread(true, true)).toEqual(['b'])
})
