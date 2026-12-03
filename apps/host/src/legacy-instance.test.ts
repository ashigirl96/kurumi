import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { legacyLabels } from './legacy-instance.ts'

test('the plists of instances are legacy, the plist of a Kurumi Home is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-legacy-labels-'))
  try {
    for (const f of [
      'dev.kurumi.host.prod.plist',
      'dev.kurumi.host.889d80faa719.plist',
      'com.example.other.plist',
    ])
      writeFileSync(join(dir, f), '')
    expect(legacyLabels(dir)).toEqual(['dev.kurumi.host.prod'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
