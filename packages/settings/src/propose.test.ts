import { describe, expect, test } from 'bun:test'

import type { RuleRow } from './judge.ts'
import { offers, proposeFrom } from './propose.ts'

const rule = (
  id: number,
  decision: RuleRow['decision'],
  extra: Partial<RuleRow> = {},
): RuleRow => ({
  id,
  agent: 'a',
  connectionId: 'c',
  host: null,
  method: 'POST',
  path: '/x/**',
  decision,
  rpcMethod: null,
  tool: null,
  source: 'cli',
  createdAt: new Date(0),
  ...extra,
})
const shape = { host: 'api.example.test', port: 443, method: 'POST', path: '/repos/o/r/issues/42' }
const host = 'api.example.test'

describe('proposeFrom', () => {
  test('狭い順に、同じ形の候補は 1 つにまとめる', () => {
    expect(proposeFrom({ defaultDecision: 'ask', rules: [] }, shape)).toEqual({
      kind: 'candidates',
      candidates: [
        { host, method: 'POST', path: '/repos/o/r/issues/42' },
        { host, method: 'POST', path: '/repos/o/r/issues/*' },
        { host, method: 'POST', path: '/**' },
      ],
    })
    expect(
      proposeFrom({ defaultDecision: 'ask', rules: [] }, { ...shape, path: '/repos/o/r' }),
    ).toMatchObject({
      candidates: [{ path: '/repos/o/r' }, { path: '/**' }],
    })
  })

  test('より厳しい Rule が決めているときは候補を出さず、その Rule を返す', () => {
    const ask = rule(3, 'ask', { path: '/repos/**' })
    expect(proposeFrom({ defaultDecision: 'allow', rules: [ask] }, shape)).toEqual({
      kind: 'blocked',
      rule: ask,
    })
    const deny = rule(4, 'deny', { method: '*', path: '/REPOS/o/**' })
    expect(proposeFrom({ defaultDecision: 'ask', rules: [deny] }, shape)).toEqual({
      kind: 'blocked',
      rule: deny,
    })
  })

  test('port が 443 でなければ host:port の Rule', () =>
    expect(
      proposeFrom({ defaultDecision: 'ask', rules: [] }, { ...shape, port: 8443, path: '/a' }),
    ).toMatchObject({ candidates: [{ host: `${host}:8443` }, { host: `${host}:8443` }] }))

  test('Rule に書けない path だけなら、書ける Rule が無い', () =>
    expect(
      proposeFrom(
        { defaultDecision: 'ask', rules: [rule(1, 'ask', { path: '/**' })] },
        {
          ...shape,
          path: '/a%20b/',
        },
      ),
    ).toEqual({ kind: 'blocked', rule: rule(1, 'ask', { path: '/**' }) }))

  test('MCP の道具の呼び出しには、同じ宛先・method・path で道具 1 つを許す候補だけを出す', () => {
    const mcp = { ...shape, path: '/mcp', mcp: { method: 'tools/call', tool: 'post_message' } }
    expect(proposeFrom({ defaultDecision: 'ask', rules: [] }, mcp)).toEqual({
      kind: 'candidates',
      candidates: [
        { host, method: 'POST', path: '/mcp', rpcMethod: 'tools/call', tool: 'post_message' },
      ],
    })
  })

  test('tools/call でない MCP の要求と、定義が変わった道具には、候補を出さない', () => {
    const ask = rule(1, 'ask', { path: '/mcp', rpcMethod: 'initialize' })
    expect(
      proposeFrom(
        { defaultDecision: 'ask', rules: [ask] },
        { ...shape, path: '/mcp', mcp: { method: 'initialize' } },
      ),
    ).toEqual({ kind: 'blocked', rule: ask })
    expect(
      proposeFrom(
        { defaultDecision: 'ask', rules: [] },
        { ...shape, path: '/mcp', mcp: { method: 'tools/call', tool: 'post', changed: true } },
      ),
    ).toMatchObject({ kind: 'blocked' })
  })

  test('確定できるのは、出した候補と宛先・method・path・JSON-RPC の method・道具の名前の全部が一致するものだけ', () => {
    const mcp = { ...shape, path: '/mcp', mcp: { method: 'tools/call', tool: 'post_message' } }
    const proposal = proposeFrom({ defaultDecision: 'ask', rules: [] }, mcp)
    const offered = {
      host,
      method: 'POST',
      path: '/mcp',
      rpcMethod: 'tools/call',
      tool: 'post_message',
    }
    expect(offers(proposal, offered)).toBe(true)
    expect(offers(proposal, { ...offered, tool: 'read_channel' })).toBe(false)
    expect(offers(proposal, { ...offered, rpcMethod: 'tools/list' })).toBe(false)
    expect(offers(proposal, { host, method: 'POST', path: '/mcp' })).toBe(false)
    expect(offers({ kind: 'unassigned' }, offered)).toBe(false)
  })
})
