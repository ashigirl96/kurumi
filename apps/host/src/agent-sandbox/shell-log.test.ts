import { expect, test } from 'bun:test'

import { pickShellGatewayEvent } from './shell-log.ts'

test('Shell の記録は 7 欄だけで、path と、Gateway の記録に後から足された欄を含まない', () => {
  const event = {
    kind: 'sent',
    connection: 'github',
    host: 'api.github.com',
    port: 443,
    method: 'GET',
    path: '/repos/secret-org/secret-repo',
    status: 200,
    body: 'token=abc',
  } as const
  const picked = pickShellGatewayEvent(event)
  expect(Object.keys(picked).toSorted()).toEqual(
    ['connection', 'host', 'kind', 'method', 'port', 'reason', 'status'].toSorted(),
  )
  expect(JSON.stringify(picked)).not.toContain('secret')
  expect(JSON.stringify(picked)).not.toContain('abc')
  expect(picked).toMatchObject({ kind: 'sent', connection: 'github', status: 200 })
})

test('断った記録は理由を持ち、Connection と method は持たない', () => {
  expect(
    pickShellGatewayEvent({
      kind: 'refused',
      status: 403,
      host: 'kurumi.internal',
      port: 443,
      reason: 'internal-api',
    }),
  ).toMatchObject({ kind: 'refused', status: 403, reason: 'internal-api', connection: undefined })
})
