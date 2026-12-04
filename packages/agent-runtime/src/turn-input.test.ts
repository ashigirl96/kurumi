import { describe, expect, test } from 'bun:test'

import { placeOf, threadRootColumn } from './conversation-place.ts'
import { planTurn } from './turn-input.ts'

const row = (platformMessageId: string, wakes: boolean) => ({ platformMessageId, wakes })

const talk = (...messages: ReturnType<typeof row>[]) =>
  ({ kind: 'conversation', messages }) as const
const occurrenceInput = { kind: 'occurrence' } as const
const anchorOf = (input: Parameters<typeof planTurn>[0], column: string) =>
  planTurn(input, placeOf(column)).indicatorAnchor

describe('Working Indicator の付け先', () => {
  test('スレッドは根、本流は起こした最後の受信（起こした受信が無ければ最後の受信）、受信が無ければ付けない', () => {
    expect(anchorOf(talk(row('1.1', true)), '1.0')).toBe('1.0')
    expect(anchorOf(talk(row('2.1', true), row('2.2', true)), '')).toBe('2.2')
    expect(anchorOf(talk(row('3.1', true), row('3.2', false)), '')).toBe('3.1')
    expect(anchorOf(talk(row('4.1', false), row('4.2', false)), '')).toBe('4.2')
    expect(anchorOf(talk(), '')).toBeUndefined()
    expect(anchorOf(talk(), '1.0')).toBeUndefined()
  })

  test('予定の回は、本流と、最初の投稿がまだ無い new-post のスレッドには付ける発言が無いので付けず、スレッドでは根に付ける', () => {
    expect(anchorOf(occurrenceInput, '')).toBeUndefined()
    expect(
      anchorOf(occurrenceInput, threadRootColumn({ kind: 'unrooted', occurrenceId: 1 })),
    ).toBeUndefined()
    expect(anchorOf(occurrenceInput, '1.0')).toBe('1.0')
  })

  test('予定の回のターンは押し込みを受けず承認を尋ねず、根がまだ無いスレッドでは途中の送信をしない', () => {
    expect(planTurn(talk(row('1.1', true)), placeOf(''))).toMatchObject({
      acceptsPush: true,
      interactive: true,
      midTurnSend: true,
    })
    expect(planTurn(occurrenceInput, placeOf('1.0'))).toMatchObject({
      acceptsPush: false,
      interactive: false,
      midTurnSend: true,
    })
    expect(planTurn(occurrenceInput, { kind: 'unrooted', occurrenceId: 1 }).midTurnSend).toBe(false)
  })
})
