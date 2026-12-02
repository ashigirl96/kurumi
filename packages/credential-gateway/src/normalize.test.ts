import { describe, expect, test } from 'bun:test'

import { methodOverride, normalizeTarget } from './normalize.ts'

describe('normalizeTarget', () => {
  const passed: [string, { path: string; query: string }][] = [
    ['/', { path: '/', query: '' }],
    ['/a/b', { path: '/a/b', query: '' }],
    ['/a/b/', { path: '/a/b/', query: '' }],
    [
      '/a?payment_method=card&x_method=1&methods=2',
      { path: '/a', query: '?payment_method=card&x_method=1&methods=2' },
    ],
    [
      '/repos/o/r/git/refs/heads/feat%2Bx',
      { path: '/repos/o/r/git/refs/heads/feat%2Bx', query: '' },
    ],
    ['/a/b.c/..d/.e', { path: '/a/b.c/..d/.e', query: '' }],
    ['/a?q=%E3%81%82&n=%F0%9F%99%82', { path: '/a', query: '?q=%E3%81%82&n=%F0%9F%99%82' }],
    ['/a?next=/b/../c', { path: '/a', query: '?next=/b/../c' }],
    ['/a?method=GET&_methods=1', { path: '/a', query: '?method=GET&_methods=1' }],
  ]
  for (const [raw, expected] of passed)
    test(`通す: ${raw}`, () => expect(normalizeTarget(raw)).toEqual(expected))

  const refused = [
    'a/b',
    '',
    '*',
    'http://other.test/x',
    '/a#frag',
    '/a?x#frag',
    '/a\\b',
    '/a\u0000b',
    '/a\tb',
    '/a\x7fb',
    '/a/é',
    '/a?x=é',
    '//a',
    '/a//b',
    '/a/./b',
    '/a/../b',
    '/a/..',
    '/..',
    '/a/..;/b',
    '/a/..;x=1/b',
    '/a/.;/b',
    '/a/..%3b/b',
    '/a/..%3B/b',
    '/a/%',
    '/a/%4',
    '/a/%zz',
    '/a%2fb',
    '/a%2Fb',
    '/a%5cb',
    '/a%5Cb',
    '/a/%2e/b',
    '/a/%2E%2e/b',
    '/a/b%00',
    '/a?_method=DELETE',
    '/a?x=1&_METHOD=PUT',
    '/a?X-HTTP-Method-Override=DELETE',
    '/a?.method=DELETE',
    '/a?[method=DELETE',
    '/a?%5Fmethod=DELETE',
    '/a?x_http.method-override=DELETE',
    '/a?x=1;_method=DELETE',
    '/a?x=1;.method=DELETE',
    '/a?_method[]=DELETE',
    '/a?_method%00=DELETE',
    '/a?x=%00',
    '/a?x=a%0Ab',
    '/a?%zz=1',
    '/a?%20_method=DELETE',
    '/a?+_method=DELETE',
    '/a?%20%20x-http-method-override=1',
    '/a?x=%zz',
    '/a?x=1&y=%E3%81',
    '/a?%5Fmethod%00x=DELETE',
  ]
  for (const raw of refused)
    test(`断る: ${JSON.stringify(raw)}`, () =>
      expect(normalizeTarget(raw)).toMatchObject({ kind: 'malformed' }))
})

describe('methodOverride', () => {
  for (const name of [
    'x-http-method-override',
    'x-http-method',
    'x-method-override',
    'x-original-url',
    'x-original-uri',
    'x-rewrite-url',
    'x-forwarded-path',
    'x-forwarded-prefix',
    'x-forwarded-uri',
  ])
    test(`${name} を断る`, () =>
      expect(methodOverride({ [name]: 'DELETE' })).toMatchObject({ kind: 'malformed' }))
  test('ほかのヘッダーは通す', () =>
    expect(methodOverride({ 'x-request-id': '1', 'content-type': 'x' })).toBeUndefined())
})
