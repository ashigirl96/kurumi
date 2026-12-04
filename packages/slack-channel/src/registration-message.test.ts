import { describe, expect, test } from 'bun:test'

import type { RegistrationMessage } from '@kurumi/agent-runtime/runtime'

import { registrationBlocks } from './registration-message.ts'

const card = (checkConnection: string | undefined): RegistrationMessage => ({
  scheduleId: 1,
  request: '新しい issue を見て',
  rule: '毎日 9:00',
  times: ['12/05 09:00'],
  delivery: 'here',
  switchable: true,
  state: 'active',
  checkConnection,
  updateTs: undefined,
})

const shown = (c: RegistrationMessage) => JSON.stringify(registrationBlocks(c))

describe('登録メッセージ', () => {
  test('起こす前の確認があれば、その Connection の名前の行を出し、無ければ出さない', () => {
    expect(shown(card('gh'))).toContain('起こす前の確認: Connection gh')
    expect(shown(card(undefined))).not.toContain('起こす前の確認')
  })
})
