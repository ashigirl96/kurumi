import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { exitCodes } from './exit-codes.ts'

const script = join(import.meta.dir, 'fixtures/open-db.ts')
const children: Bun.Subprocess<'ignore', 'pipe', 'inherit'>[] = []
const dirs: string[] = []

const open = (file: string) => {
  const child = Bun.spawn(['bun', script, file], { stdout: 'pipe', stderr: 'inherit' })
  children.push(child)
  return child
}

afterEach(() => {
  for (const c of children.splice(0)) c.kill()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

test('a second process on the same database exits with the lock exit code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-lock-'))
  dirs.push(dir)
  const file = join(dir, 'kurumi.db')
  const first = open(file)
  const reader = first.stdout.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('opened')
  const second = open(file)
  expect(await second.exited).toBe(exitCodes.lock)
  expect(first.killed).toBe(false)
})
