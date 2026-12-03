import { expect, test } from 'bun:test'

import { dockerNames } from './docker-names.ts'

test('the names differ across Kurumi Homes', () => {
  const a = dockerNames('aaaaaaaaaaaa', 'prod')
  const b = dockerNames('bbbbbbbbbbbb', 'prod')
  for (const key of ['relay', 'relayLabel', 'agentLabel'] as const) expect(a[key]).not.toBe(b[key])
  expect(dockerNames('aaaaaaaaaaaa', 'dev').relay).not.toBe(a.relay)
})
