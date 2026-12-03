import { release, tryLock } from './lock.ts'
import { updateLockPath } from './paths.ts'
import { UserError } from './user-error.ts'

export const takeUpdateLock = (home: string) => tryLock(updateLockPath(home))

export const isUpdating = (home: string) => {
  const fd = tryLock(updateLockPath(home), 'shared')
  if (fd !== undefined) release(fd)
  return fd === undefined
}

export const holdUpdateLock = (home: string) => {
  const fd = tryLock(updateLockPath(home), 'shared')
  if (fd === undefined) throw new UserError('an update is running; try again when it has finished')
  return fd
}
