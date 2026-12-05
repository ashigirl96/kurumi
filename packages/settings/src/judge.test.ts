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

describe('decide: 道具の名前を持つ古い Rule', () => {
  test('どの要求にも当たらない', () => {
    const old = rule(1, 'allow', {
      method: 'POST',
      path: '/**',
      rpcMethod: 'tools/call',
      tool: 'x',
    })
    expect(against('ask', [old], { ...shape, method: 'POST', path: '/mcp' }).decision).toBe('ask')
  })
})
