import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { nameRule } from './names.ts'
import { UserError } from './user-error.ts'

const instancesDir = (home: string) => join(home, 'instances')

const finderFile = '.DS_Store'

export const legacyDir = (home: string, name: string) => join(instancesDir(home), name)

export const legacyLabel = (name: string) => `dev.kurumi.host.${name}`

export const legacyLockPath = (home: string, name: string) =>
  join(legacyDir(home, name), 'host.lock')

export const legacyDbPath = (home: string, name: string) => join(legacyDir(home, name), 'kurumi.db')

export const legacyInstance = (home: string) => {
  if (!existsSync(instancesDir(home))) return undefined
  const names = readdirSync(instancesDir(home), { withFileTypes: true })
    .filter((e) => e.isDirectory() && nameRule.test(e.name))
    .map((e) => e.name)
    .toSorted()
  if (names.length > 1)
    throw new UserError(
      `${home} has instances ${names.join(', ')}, but a home now runs one host; move all but one out of ${instancesDir(home)} and run this again`,
    )
  return names[0]
}

const removeIfOnlyFinderFiles = (dir: string) => {
  if (existsSync(dir) && readdirSync(dir).every((e) => e === finderFile))
    rmSync(dir, { recursive: true, force: true })
}

export const legacyEntries = (home: string, name: string) =>
  readdirSync(legacyDir(home, name)).filter((e) => e !== finderFile)

// Kurumi Home の識別子（home.ts の 12 桁の 16 進）も nameRule に当たるので、今の形の label を外す。
const isHomeId = (name: string) => /^[0-9a-f]{12}$/.test(name)

export const legacyLabels = (launchAgents: string) =>
  existsSync(launchAgents)
    ? readdirSync(launchAgents).flatMap((f) => {
        const name = /^dev\.kurumi\.host\.(.+)\.plist$/.exec(f)?.[1]
        return name !== undefined && nameRule.test(name) && !isHomeId(name)
          ? [legacyLabel(name)]
          : []
      })
    : []

export const flattenInstance = (home: string, name: string) => {
  const dir = legacyDir(home, name)
  const entries = legacyEntries(home, name)
  const taken = entries.filter((e) => existsSync(join(home, e)))
  if (taken.length > 0)
    throw new UserError(
      `cannot move instance ${name} into ${home}: ${taken.join(', ')} already exist there`,
    )
  for (const e of entries) renameSync(join(dir, e), join(home, e))
  removeIfOnlyFinderFiles(dir)
  removeIfOnlyFinderFiles(instancesDir(home))
}

export const unflattenInstance = (home: string, name: string, entries: readonly string[]) => {
  mkdirSync(legacyDir(home, name), { recursive: true })
  const movable = (e: string) =>
    existsSync(join(home, e)) && !existsSync(join(legacyDir(home, name), e))
  for (const e of entries.filter(movable)) renameSync(join(home, e), join(legacyDir(home, name), e))
}
