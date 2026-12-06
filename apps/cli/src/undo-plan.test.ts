import { expect, test } from 'bun:test'

import { undoPlan } from './install.ts'

test('undoPlan undoes the steps in reverse: the DB, then the host', () => {
  expect(
    undoPlan([
      { kind: 'stopped', label: 'dev.kurumi.host.x', managed: true },
      { kind: 'backedUp', backup: '/backup' },
      { kind: 'migrationStarted', backup: '/backup' },
    ]).map((u) => u.kind),
  ).toEqual(['restoreDatabases', 'restart'])
})
