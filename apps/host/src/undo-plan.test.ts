import { expect, test } from 'bun:test'

import { undoPlan } from './install.ts'

test('undoPlan undoes the steps in reverse: the DB, the layout, then the host', () => {
  expect(
    undoPlan([
      { kind: 'stopped', plistLabels: ['dev.kurumi.host.x'] },
      { kind: 'backedUp', backup: '/backup' },
      { kind: 'flattened', instance: 'prod', entries: ['kurumi.db'] },
      { kind: 'migrationStarted', backup: '/backup' },
    ]).map((u) => u.kind),
  ).toEqual(['restoreDatabases', 'unflatten', 'restart'])
})
