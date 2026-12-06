import { expect, test } from 'bun:test'

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { type ToolCall, toolCallLimits } from '@kurumi/host-api'

import { recordToolCalls } from './tool-calls.ts'

const token = 'secret-proxy-token'
// SDKMessage の全項目を埋めずに、Tool Call の記録が読む項目だけを持つ fixture を作る
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const message = (fixture: object) => fixture as SDKMessage
const use = (id: string, input: Record<string, unknown>, name = 'Bash') =>
  message({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
const result = (id: string, content: unknown, isError?: boolean) =>
  message({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  })
const record = (messages: SDKMessage[]) =>
  messages.reduce<readonly ToolCall[]>((calls, m, i) => recordToolCalls(calls, m, i, token), [])

test('tool_use のあとに tool_result が来ると、完了した Tool Call になる', () => {
  expect(record([use('a', { command: 'ls' }), result('a', 'file.txt')])).toEqual([
    {
      id: 'a',
      name: 'Bash',
      input: { command: 'ls' },
      startedAt: 0,
      result: { isError: false, output: 'file.txt', finishedAt: 1 },
    },
  ])
})

test('is_error の tool_result は isError になる', () => {
  expect(record([use('a', {}), result('a', 'boom', true)])[0]?.result?.isError).toBe(true)
})

test('Bash の command は改行を保ち、文字列でない入力は JSON になる', () => {
  const [call] = record([use('a', { command: "codemode exec '\nfoo()\n'", timeout: 5 })])
  expect(call?.input).toEqual({ command: "codemode exec '\nfoo()\n'", timeout: '5' })
})

test('配列の content は text を改行で繋ぎ、ほかのブロックは種類で表す', () => {
  const content = [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]
  expect(record([use('a', {}), result('a', content)])[0]?.result?.output).toBe('a\n[image]\nb')
})

test('proxy token は入力にも出力にも残らない', () => {
  const [call] = record([use('a', { command: `echo ${token}` }), result('a', `x${token}y`)])
  expect(JSON.stringify(call)).not.toContain(token)
  expect(call?.input['command']).toBe('echo [proxy token]')
})

test('長い出力は上限で切り、切った文字数を添える', () => {
  const long = 'x'.repeat(toolCallLimits.characters + 7)
  const output = record([use('a', {}), result('a', long)])[0]?.result?.output
  expect(output).toBe(`${'x'.repeat(toolCallLimits.characters)}\n[7 characters cut]`)
})

test('上限を超えたら新しい Tool Call を残す', () => {
  const calls = record(
    Array.from({ length: toolCallLimits.calls + 2 }, (_, i) => use(`id${i}`, {})),
  )
  expect(calls).toHaveLength(toolCallLimits.calls)
  expect(calls[0]?.id).toBe('id2')
})

test('再送された tool_use と、未知の id の tool_result は無視する', () => {
  const calls = record([use('a', {}), use('a', {}), result('zzz', 'x')])
  expect(calls).toHaveLength(1)
  expect(calls[0]?.result).toBeUndefined()
})

test('関係のないメッセージでは同じ配列を返す', () => {
  const calls: readonly ToolCall[] = []
  expect(recordToolCalls(calls, message({ type: 'system' }), 0, token)).toBe(calls)
})

test('id か name が文字列でない tool_use は記録しない', () => {
  const content = [
    { type: 'tool_use', id: 7, name: 'Bash', input: {} },
    { type: 'tool_use', id: 'b', name: { x: 1 }, input: {} },
  ]
  expect(record([message({ type: 'assistant', message: { content } })])).toEqual([])
})
