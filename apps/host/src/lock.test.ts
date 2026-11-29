import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { lockSupported, release, tryLock } from './lock.ts'

const dirs: string[] = []

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-lock-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

test.skipIf(!lockSupported)(
  'the lock can be taken again after the parent dies leaving a child',
  async () => {
    const dir = tempDir()
    const parent = Bun.spawn(['bun', join(import.meta.dir, 'fixtures/spawn-child.ts'), dir], {
      stdout: 'pipe',
      stderr: 'inherit',
    })
    const { value } = await parent.stdout.getReader().read()
    expect(new TextDecoder().decode(value)).toContain('held')
    parent.kill('SIGKILL')
    await parent.exited
    expect(tryLock(join(dir, 'host.lock'))).toBeDefined()
  },
)

test.skipIf(!lockSupported)('release hands the lock back', () => {
  const path = join(tempDir(), 'a.lock')
  const fd = tryLock(path)!
  expect(tryLock(path)).toBeUndefined()
  release(fd)
  expect(tryLock(path)).toBeDefined()
})

test.skipIf(!lockSupported)('shared locks coexist and exclude an exclusive lock both ways', () => {
  const path = join(tempDir(), 'a.lock')
  const a = tryLock(path, 'shared')!
  const b = tryLock(path, 'shared')
  expect(b).toBeDefined()
  expect(tryLock(path)).toBeUndefined()
  release(a)
  expect(tryLock(path)).toBeUndefined()
  release(b!)
  const exclusive = tryLock(path)!
  expect(tryLock(path, 'shared')).toBeUndefined()
  release(exclusive)
  expect(tryLock(path, 'shared')).toBeDefined()
})
