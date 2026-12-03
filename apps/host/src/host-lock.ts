import { ftruncateSync, readFileSync, writeSync } from 'node:fs'

import type { Origin } from './home.ts'
import { release, tryLock } from './lock.ts'
import { hostLockPath } from './paths.ts'
import { UserError } from './user-error.ts'

export const tryHostLock = (home: string) => tryLock(hostLockPath(home))

export const lockAndRecordRelease = (home: string, origin: Origin) => {
  const fd = tryHostLock(home)
  if (fd === undefined) return fd
  ftruncateSync(fd, 0)
  writeSync(fd, origin.kind === 'release' ? origin.commit : 'worktree', 0)
  return fd
}

export const isLocked = (path: string) => {
  const fd = tryLock(path)
  if (fd === undefined) return true
  release(fd)
  return false
}

export const isRunning = (home: string) => isLocked(hostLockPath(home))

export const assertSameRelease = (home: string, commit: string) => {
  if (!isRunning(home)) return
  const running = readFileSync(hostLockPath(home), 'utf8').trim() || 'not recorded yet'
  if (running !== commit)
    throw new UserError(
      `the host runs release ${running}, but this is release ${commit}; run kurumi update or stop the host`,
    )
}
