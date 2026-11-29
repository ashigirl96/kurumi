import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { exitCodes } from './exit-codes.ts'
import { lockSupported, release, tryLock } from './lock.ts'

const fixtures = join(import.meta.dir, 'fixtures')
const children: Bun.Subprocess<'ignore', 'pipe', 'inherit'>[] = []
const dirs: string[] = []

const tempHome = () => {
  const dir = mkdtempSync(join(tmpdir(), 'kurumi-lock-'))
  dirs.push(dir)
  return dir
}

const start = (fixture: string, home: string) => {
  const child = Bun.spawn(['bun', join(fixtures, fixture), home], {
    stdout: 'pipe',
    stderr: 'inherit',
  })
  children.push(child)
  return child
}

const held = async (child: (typeof children)[number]) => {
  const { value } = await child.stdout.getReader().read()
  expect(new TextDecoder().decode(value)).toContain('held')
}

afterEach(() => {
  for (const c of children.splice(0)) c.kill()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

test.skipIf(!lockSupported)('a second host on the same home exits with the lock code', async () => {
  const home = tempHome()
  const first = start('hold-host.ts', home)
  await held(first)
  expect(await start('hold-host.ts', home).exited).toBe(exitCodes.lock)
  expect(first.killed).toBe(false)
})

test.skipIf(!lockSupported)('hosts on different homes run side by side', async () => {
  await held(start('hold-host.ts', tempHome()))
  await held(start('hold-host.ts', tempHome()))
})

test.skipIf(!lockSupported)('the home can be locked again right after kill -9', async () => {
  const home = tempHome()
  const first = start('hold-host.ts', home)
  await held(first)
  first.kill('SIGKILL')
  await first.exited
  await held(start('hold-host.ts', home))
})

test.skipIf(!lockSupported)(
  'the home can be locked again after the parent dies leaving a child',
  async () => {
    const home = tempHome()
    const parent = start('spawn-child.ts', home)
    await held(parent)
    parent.kill('SIGKILL')
    await parent.exited
    await held(start('hold-host.ts', home))
  },
)

test.skipIf(!lockSupported)('the lock survives garbage collection', async () => {
  const home = tempHome()
  await held(start('hold-host.ts', home))
  await Bun.sleep(500)
  expect(await start('hold-host.ts', home).exited).toBe(exitCodes.lock)
})

test.skipIf(!lockSupported)(
  'another process can read the database while the host holds it',
  async () => {
    const home = tempHome()
    await held(start('hold-host.ts', home))
    const reader = new Database(join(home, 'kurumi.db'), { readonly: true })
    expect(
      reader.query("select count(*) as n from sqlite_master where name = 'sessions'").get(),
    ).toEqual({ n: 1 })
    reader.close()
  },
)

test.skipIf(!lockSupported)('release hands the lock back', () => {
  const path = join(tempHome(), 'a.lock')
  const fd = tryLock(path)!
  expect(tryLock(path)).toBeUndefined()
  release(fd)
  expect(tryLock(path)).toBeDefined()
})
