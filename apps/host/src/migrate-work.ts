import { lstatSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'

import { ensureRealDir, errorCode } from './real-dir.ts'

const missing = (path: string) => {
  try {
    lstatSync(path)
    return false
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return true
    throw e
  }
}

const moveIfFree = (from: string, to: string) => {
  if (missing(to)) renameSync(from, to)
}

const userInstructions = new Set(['CLAUDE.md', '.claude'])

/** 共有の `work/` と会話記録の `-work` を、Agent Home の形へ移す。ディスクの今の状態から決めるので、どこで落ちても流し直せる */
export const migrateWork = (home: string, agentHome: string, projectsDirs: readonly string[]) => {
  const work = join(home, 'work')
  if (!missing(work)) {
    const workspace = join(agentHome, 'workspace')
    ensureRealDir(agentHome)
    ensureRealDir(workspace)
    for (const name of readdirSync(work))
      moveIfFree(
        join(work, name),
        userInstructions.has(name) ? join(agentHome, name) : join(workspace, name),
      )
    try {
      rmdirSync(work)
    } catch (e) {
      if (errorCode(e) !== 'ENOTEMPTY' && errorCode(e) !== 'EEXIST') throw e
    }
  }
  for (const projects of projectsDirs) {
    const old = join(projects, '-work')
    if (!missing(old)) moveIfFree(old, join(projects, 'kurumi'))
  }
}
