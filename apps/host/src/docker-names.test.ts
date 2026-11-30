import { expect, test } from 'bun:test'

import { dockerNames } from './docker-names.ts'

test('the names differ across Kurumi Homes and never equal the interim production names', () => {
  const a = dockerNames('aaaaaaaaaaaa', 'prod')
  const b = dockerNames('bbbbbbbbbbbb', 'prod')
  for (const key of ['relay', 'relayLabel', 'agentLabel'] as const) expect(a[key]).not.toBe(b[key])
  const interim = ['kurumi-relay-prod', 'kurumi.agent=prod', 'kurumi.relay=prod']
  for (const name of Object.values(a)) expect(interim).not.toContain(name)
  expect(dockerNames('aaaaaaaaaaaa', 'dev').relay).not.toBe(a.relay)
})
