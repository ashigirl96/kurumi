import { describe, expect, test } from 'bun:test'

import { type RuleRow, decide, matchPath, validateRule } from './judge.ts'

describe('matchPath', () => {
  const cases: [string, string, boolean][] = [
    ['/repos/*/*/issues', '/repos/a/b/issues', true],
    ['/repos/*/*/issues', '/repos/a/b/c/issues', false],
    ['/repos/*/*/issues', '/repos/a/issues', false],
    ['/repos/*', '/repos/', false],
    ['/repos/*', '/repos', false],
    ['/repos/**', '/repos', true],
    ['/repos/**', '/repos/a/b/c', true],
    ['/repos/*/*/issues/**', '/repos/a/b/issues', true],
    ['/repos/*/*/issues/**', '/repos/a/b/issues/1/comments', true],
    ['/repos/*/*/issues/**', '/repos/a/b/pulls/1', false],
    ['/**', '/', true],
    ['/', '/', true],
    ['/a', '/A', false],
    ['/a', '/%61', true],
    ['/repos/private', '/repos/%70rivate', true],
    ['/repos/private/**', '/repos/%70rivate/x', true],
    ['/a/b', '/a%2Fb', false],
    ['/a', '/%zz', false],
  ]
  for (const [pattern, path, expected] of cases)
    test(`${pattern} vs ${path}`, () => expect(matchPath(pattern, path)).toBe(expected))
})

const rule = (
  id: number,
  decision: RuleRow['decision'],
  extra: Partial<RuleRow> = {},
): RuleRow => ({
  id,
  agent: 'a',
  connectionId: 'c',
  host: null,
  method: 'GET',
  path: '/x/**',
  rpcMethod: null,
  tool: null,
  decision,
  source: 'cli',
  createdAt: new Date(0),
  ...extra,
})
const shape = { host: 'api.example.test', port: 443, method: 'GET', path: '/x/1' }
const against = (defaultDecision: RuleRow['decision'], rules: RuleRow[], s = shape) =>
  decide({ defaultDecision, rules }, s)

describe('decide', () => {
  test('どの Rule にも当たらなければ Default Decision', () =>
    expect(against('ask', [rule(1, 'allow', { path: '/y' })])).toEqual({
      decision: 'ask',
      rule: undefined,
    }))

  test('許可と拒否が両方当たれば拒否、承認と許可なら承認', () => {
    const deny = rule(2, 'deny')
    const ask = rule(3, 'ask')
    expect(against('allow', [rule(1, 'allow'), deny]).rule).toBe(deny)
    expect(against('allow', [rule(1, 'allow'), ask]).rule).toBe(ask)
  })

  test('同じ厳しさなら id の小さい Rule', () => {
    const first = rule(5, 'deny')
    expect(against('allow', [rule(9, 'deny'), first]).rule).toBe(first)
  })

  test('Default Decision が拒否でも、許可の Rule が当たれば許可', () =>
    expect(against('deny', [rule(1, 'allow')]).decision).toBe('allow'))

  test('method と host は、書いてあるときだけ絞る', () => {
    const others = [
      rule(1, 'deny', { method: 'POST' }),
      rule(2, 'deny', { host: 'other.test' }),
      rule(3, 'deny', { host: 'api.example.test:8443' }),
    ]
    expect(against('allow', others).decision).toBe('allow')
    expect(against('allow', [rule(1, 'deny', { method: '*' })]).decision).toBe('deny')
    expect(against('allow', [rule(1, 'deny', { host: 'api.example.test' })]).decision).toBe('deny')
    expect(against('allow', [rule(1, 'deny', { host: 'api.example.test:443' })]).decision).toBe(
      'deny',
    )
  })

  test('拒否と承認の Rule は、末尾の /・大文字小文字・; 以降の違いでは抜けられず、許可の Rule は厳しいまま', () => {
    const variants = [
      '/repos/a/b/',
      '/Repos/A/B',
      '/repos/a/b;x=1',
      '/repos/a;v/b',
      '/repos/%41/B/',
    ]
    for (const decision of ['deny', 'ask'] as const)
      for (const path of variants)
        expect(
          against('allow', [rule(1, decision, { path: '/repos/*/*' })], { ...shape, path })
            .decision,
        ).toBe(decision)
    for (const path of variants.filter((v) => !v.includes(';')))
      expect(
        against('ask', [rule(1, 'allow', { path: '/repos/*/*' })], { ...shape, path }).decision,
      ).toBe('ask')
    expect(
      against('ask', [rule(1, 'allow', { path: '/repos/*/*' })], { ...shape, path: '/repos/a/b' })
        .decision,
    ).toBe('allow')
  })

  test('拒否の Rule 自身の path に大文字や ; があっても、同じ畳み方で当たる', () => {
    for (const path of ['/Repos/Secret', '/repos/secret;v=1/x'])
      expect(
        against('allow', [rule(1, 'deny', { path })], { ...shape, path: '/repos/secret/x' })
          .decision,
      ).toBe(path === '/Repos/Secret' ? 'allow' : 'deny')
    expect(
      against('allow', [rule(1, 'deny', { path: '/Repos/Secret' })], {
        ...shape,
        path: '/repos/secret',
      }).decision,
    ).toBe('deny')
  })

  test('% の違いで拒否の Rule を抜けられない', () =>
    expect(
      against('allow', [rule(1, 'deny', { path: '/x/secret' })], { ...shape, path: '/x/%73ecret' })
        .decision,
    ).toBe('deny'))
})

describe('validateRule', () => {
  test('型と method と host の書き方', () => {
    const ok = { host: null, method: 'GET', path: '/a/*/b/**' }
    expect(validateRule(ok)).toBeUndefined()
    for (const bad of [
      { ...ok, path: 'a' },
      { ...ok, path: '/a//b' },
      { ...ok, path: '/a/**/b' },
      { ...ok, path: '/a/b*' },
      { ...ok, path: '/a/../b' },
      { ...ok, path: '/a/%41' },
      { ...ok, path: '/a?x' },
      { ...ok, method: 'get' },
      { ...ok, method: 'GET,POST' },
      { ...ok, host: 'Api.Example.test' },
      { ...ok, host: 'a.test:0' },
    ])
      expect(validateRule(bad)).toBeString()
    expect(validateRule({ ...ok, method: '*', host: 'a.test:8443' })).toBeUndefined()
  })
})

const mcp = (method: string, tool?: string, changed?: true) => ({
  ...shape,
  method: 'POST',
  path: '/mcp',
  mcp: { method, ...(tool && { tool }), ...(changed && { changed }) },
})
const post = (id: number, decision: RuleRow['decision'], extra: Partial<RuleRow> = {}) =>
  rule(id, decision, { method: 'POST', path: '/mcp', rpcMethod: 'tools/call', ...extra })

describe('decide: MCP', () => {
  test('道具を名指さない許可の Rule は、道具の呼び出しを許さず、配管だけを許す', () => {
    const wide = [rule(1, 'allow', { method: 'POST', path: '/**' })]
    expect(against('ask', wide, mcp('tools/call', 'delete_repo')).decision).toBe('ask')
    expect(against('deny', wide, mcp('tools/list')).decision).toBe('allow')
  })

  test('道具を名指さない拒否の Rule は、道具の呼び出しにも当たる', () =>
    expect(
      against('allow', [rule(1, 'deny', { method: 'POST', path: '/**' })], mcp('tools/call', 'x'))
        .decision,
    ).toBe('deny'))

  test('道具の名前の Rule で、ある道具は通り、別の道具は既定の承認になる', () => {
    const rules = [post(1, 'allow', { tool: 'read_channel' })]
    expect(against('ask', rules, mcp('tools/call', 'read_channel')).decision).toBe('allow')
    expect(against('ask', rules, mcp('tools/call', 'post_message')).decision).toBe('ask')
  })

  test('rpc と tool を持つ Rule は、MCP でない要求には当たらない', () =>
    expect(
      against('ask', [post(1, 'allow', { tool: 'x' })], { ...shape, method: 'POST', path: '/mcp' })
        .decision,
    ).toBe('ask'))

  test('拒否と承認の Rule は、道具の名前の大小文字や互換文字の違いでは抜けられない', () => {
    for (const tool of ['Delete_Repo', 'DELETE_REPO', 'delete_repo'])
      expect(
        against('allow', [post(1, 'deny', { tool: 'delete_repo' })], mcp('tools/call', tool))
          .decision,
      ).toBe('deny')
    expect(
      against('ask', [post(1, 'allow', { tool: 'delete_repo' })], mcp('tools/call', 'Delete_Repo'))
        .decision,
    ).toBe('ask')
  })

  test('配管は、Rule に当たらず既定が承認なら通り、既定が拒否なら拒否のまま', () => {
    for (const method of ['initialize', 'notifications/initialized', 'tools/list'])
      expect(against('ask', [], mcp(method)).decision).toBe('allow')
    expect(against('deny', [], mcp('tools/list')).decision).toBe('deny')
    expect(against('ask', [], mcp('tools/call', 'x')).decision).toBe('ask')
    expect(
      against('ask', [post(1, 'deny', { rpcMethod: 'tools/list' })], mcp('tools/list')).decision,
    ).toBe('deny')
  })

  test('定義が変わった道具は、既定が許可でなければ許可の Rule でも承認になり、許可なら通る', () => {
    const rules = [post(1, 'allow', { tool: 'post_message' })]
    expect(against('ask', rules, mcp('tools/call', 'post_message', true))).toEqual({
      decision: 'ask',
      rule: rules[0],
    })
    expect(against('deny', rules, mcp('tools/call', 'post_message', true)).decision).toBe('ask')
    expect(against('allow', [], mcp('tools/call', 'post_message', true)).decision).toBe('allow')
    expect(
      against(
        'allow',
        [post(1, 'deny', { tool: 'post_message' })],
        mcp('tools/call', 'post_message', true),
      ).decision,
    ).toBe('deny')
  })

  test('rpc と tool の書き方', () => {
    const ok = { host: null, method: 'POST', path: '/**' }
    expect(validateRule({ ...ok, rpcMethod: 'tools/call', tool: 'a.b-c_1' })).toBeUndefined()
    expect(validateRule({ ...ok, rpcMethod: 'tools/list' })).toBeUndefined()
    expect(validateRule({ ...ok, rpcMethod: 'tasks/update' })).toBeDefined()
    expect(validateRule({ ...ok, tool: 'a b' })).toBeDefined()
    expect(validateRule({ ...ok, rpcMethod: 'tools/list', tool: 'a' })).toBeDefined()
  })
})
