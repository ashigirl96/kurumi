import { expect, test } from 'bun:test'

import { dockerNames } from './docker-names.ts'

test('the names differ across Kurumi Homes', () => {
  const a = dockerNames('aaaaaaaaaaaa')
  const b = dockerNames('bbbbbbbbbbbb')
  for (const key of ['relay', 'relayLabel', 'agentLabel'] as const) expect(a[key]).not.toBe(b[key])
})
