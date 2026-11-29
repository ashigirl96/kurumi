import { UserError } from './credentials/values.ts'
import { tryLock } from './lock.ts'
import { updateLockPath } from './paths.ts'

export const takeUpdateLock = (home: string) => tryLock(updateLockPath(home))

export const holdUpdateLock = (home: string) => {
  const fd = tryLock(updateLockPath(home), 'shared')
  if (fd === undefined) throw new UserError('an update is running; try again when it has finished')
  return fd
}
