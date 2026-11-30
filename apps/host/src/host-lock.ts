import { ftruncateSync, readFileSync, writeSync } from 'node:fs'

import { UserError } from './credentials/values.ts'
import type { Origin } from './home.ts'
import { release, tryLock } from './lock.ts'
import { hostLockPath, instanceNames } from './paths.ts'

export const tryHostLock = (home: string, instance: string) => tryLock(hostLockPath(home, instance))

export const lockAndRecordRelease = (home: string, instance: string, origin: Origin) => {
  const fd = tryHostLock(home, instance)
  if (fd === undefined) return fd
  ftruncateSync(fd, 0)
  writeSync(fd, origin.kind === 'release' ? origin.commit : 'worktree', 0)
  return fd
}

export const isRunning = (home: string, instance: string) => {
  const fd = tryHostLock(home, instance)
  if (fd === undefined) return true
  release(fd)
  return false
}

export const assertSameRelease = (home: string, commit: string) => {
  for (const name of instanceNames(home)) {
    if (!isRunning(home, name)) continue
    const running = readFileSync(hostLockPath(home, name), 'utf8').trim() || 'not recorded yet'
    if (running !== commit)
      throw new UserError(
        `instance ${name} runs release ${running}, but this is release ${commit}; run kurumi update or stop the instance`,
      )
  }
}
