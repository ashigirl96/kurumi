import { describe, expect, test } from 'bun:test'

import { placeOf, postTarget, threadRootColumn } from './conversation-place.ts'

describe('会話の場所', () => {
  test('列の値と場所は往復し、配達先の根はスレッドにだけある', () => {
    for (const column of ['', '1700.1', 'unrooted:7'])
      expect(threadRootColumn(placeOf(column))).toBe(column)
    expect(placeOf('unrooted:7')).toEqual({ kind: 'unrooted', occurrenceId: 7 })
    expect(['', '1700.1', 'unrooted:7'].map((c) => postTarget(placeOf(c)))).toEqual([
      undefined,
      '1700.1',
      undefined,
    ])
  })
})
