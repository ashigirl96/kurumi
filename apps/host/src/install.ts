import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { connectorImageTag } from '@kurumi/agent-runtime/connector-sandbox'

import {
  createBackup,
  firstBackupTo,
  pruneBackups,
  restoreDatabase,
  restoreStore,
} from './backup.ts'
import { migrateStore } from './connection-store.ts'
import { exitCodes } from './exit-codes.ts'
import { migrateHome } from './home-db.ts'
import { type Origin, type Places, isUnrecorded, openHome } from './home.ts'
import { isLocked } from './host-lock.ts'
import { prepareImage } from './image.ts'
import {
  bootoutAgent,
  bootstrapAgent,
  hostLabel,
  isLoaded,
  plistPathOf,
  writePlist,
} from './launch-agent.ts'
import {
  flattenInstance,
  legacyDbPath,
  legacyDir,
  legacyEntries,
  legacyInstance,
  legacyLabel,
  legacyLabels,
  legacyLockPath,
  unflattenInstance,
} from './legacy-instance.ts'
import { release } from './lock.ts'
import { dbPath, hostLockPath, hostLogPath, imageRecordPath } from './paths.ts'
import {
  type InstallFlags,
  currentCommit,
  holdSignals,
  previousCommit,
  pruneReleases,
  switchCurrent,
  writeWrapper,
} from './release.ts'
import type { System } from './system.ts'
import { activeTurns } from './turns.ts'
import { takeUpdateLock } from './update-lock.ts'
import { UserError } from './user-error.ts'

export type InstallDeps = {
  readonly system: System
  readonly origin: Origin
  readonly places: Places
  readonly homePath: string
  readonly out: (line: string) => void
  readonly err: (line: string) => void
}

const turnPollMs = 2000
const turnWaitMs = 15 * 60_000
const stopWaitMs = 30_000
// launchd は直前の起動から 10 秒以内の起動し直しを約 9 秒遅らせるので、それより長く待つ。
const connectWaitMs = 30_000

export type Step =
  | { readonly kind: 'stopped'; readonly plistLabels: readonly string[] }
  | { readonly kind: 'backedUp'; readonly backup: string }
  | { readonly kind: 'flattened'; readonly instance: string; readonly entries: readonly string[] }
  | { readonly kind: 'migrationStarted'; readonly backup: string }

export type Undo =
  | { readonly kind: 'restart'; readonly plistLabels: readonly string[] }
  | { readonly kind: 'unflatten'; readonly instance: string; readonly entries: readonly string[] }
  | { readonly kind: 'restoreDatabases'; readonly backup: string }

const undoOf = (step: Step): Undo[] => {
  if (step.kind === 'stopped')
    return step.plistLabels.length > 0 ? [{ kind: 'restart', plistLabels: step.plistLabels }] : []
  if (step.kind === 'flattened')
    return [{ kind: 'unflatten', instance: step.instance, entries: step.entries }]
  if (step.kind === 'migrationStarted') return [{ kind: 'restoreDatabases', backup: step.backup }]
  return []
}

export const undoPlan = (progress: readonly Step[]): Undo[] => progress.toReversed().flatMap(undoOf)

const waitUntil = async (
  system: System,
  timeoutMs: number,
  intervalMs: number,
  done: () => boolean,
) => {
  const deadline = system.now() + timeoutMs
  for (;;) {
    if (done()) return true
    if (system.now() >= deadline) return false
    await system.sleep(intervalMs)
  }
}

const verifyHostEntry = async ({ system, origin, places }: InstallDeps) => {
  const empty = mkdtempSync(join(tmpdir(), 'kurumi-update-check-'))
  try {
    const r = await system.run({
      cmd: [join(origin.root, 'bun'), '--no-env-file', join(origin.root, 'apps/host/src/main.ts')],
      env: { KURUMI_HOME: empty, KURUMI_USER_HOME: places.userHome },
    })
    if (r.code !== exitCodes.config)
      throw new UserError(
        `the new release does not start (expected exit ${exitCodes.config}, got ${r.code}): ${r.stderr.trim()}`,
      )
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
}

const rollback = async (deps: InstallDeps, progress: readonly Step[]) => {
  const problems: string[] = []
  for (const undo of undoPlan(progress)) {
    try {
      switch (undo.kind) {
        case 'restoreDatabases':
          restoreDatabase(deps.homePath, undo.backup)
          restoreStore(deps.homePath, undo.backup)
          break
        case 'unflatten':
          unflattenInstance(deps.homePath, undo.instance, undo.entries)
          break
        case 'restart':
          for (const label of undo.plistLabels) {
            try {
              await bootstrapAgent(deps.system, deps.places, label)
            } catch (e) {
              problems.push(e instanceof Error ? e.message : String(e))
            }
          }
          break
      }
    } catch (e) {
      problems.push(`${undo.kind}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { rolledBack: undoPlan(progress).length > 0, problems }
}

const connected = (log: string, offset: number) =>
  existsSync(log) && readFileSync(log).subarray(offset).includes('"event":"connected"')

const logSize = (log: string) => (existsSync(log) ? statSync(log).size : 0)

type Flattened = Extract<Step, { kind: 'flattened' }>

const manualRestore = (
  deps: InstallDeps,
  { label, flattened }: Applied,
  backup: string,
  previous: string | undefined,
) => {
  const home = deps.homePath
  const db = flattened ? legacyDbPath(home, flattened.instance) : dbPath(home)
  return [
    `previous release: ${previous === undefined ? 'none' : join(deps.places.releases, previous)}`,
    `backup: ${backup}`,
    'to go back by hand:',
    `  launchctl bootout gui/${process.getuid!()}/${label}`,
    ...(flattened
      ? [
          `  remove ${plistPathOf(deps.places, label)}`,
          `  move ${flattened.entries.join(', ')} from ${home} back into ${legacyDir(home, flattened.instance)}`,
        ]
      : []),
    `  copy ${backup}/connections.db (if it exists) over ${home}/connections.db and ${backup}/kurumi.db over ${db} (remove the -wal and -shm files next to each DB; the key file is outside the home and stays)`,
    `  point ${deps.places.current} at the previous release`,
    flattened
      ? `  kurumi launch-agent install ${flattened.instance}`
      : `  launchctl bootstrap gui/${process.getuid!()} ${plistPathOf(deps.places, label)}`,
    'writes made after the update released its lock are lost when the backup is copied back',
  ].join('\n')
}

const restartHost = async (
  deps: InstallDeps,
  applied: Applied,
  backup: string,
  previous: string | undefined,
) => {
  const { system, places, homePath } = deps
  for (const label of applied.oldLabels) rmSync(plistPathOf(places, label), { force: true })
  const log = hostLogPath(homePath)
  const offset = logSize(log)
  let failed: string | undefined
  try {
    await writePlist(system, {
      places,
      home: homePath,
      label: applied.label,
      slackApiBase: process.env.KURUMI_SLACK_API_BASE,
    })
    await bootstrapAgent(system, places, applied.label)
    if (!(await waitUntil(system, connectWaitMs, 500, () => connected(log, offset))))
      failed = `no connection in ${connectWaitMs / 1000} s`
  } catch (e) {
    failed = e instanceof Error ? e.message : String(e)
  }
  if (failed === undefined) return true
  await bootoutAgent(system, applied.label)
  deps.err(`host: ${failed}\nlog: ${log}`)
  deps.err(manualRestore(deps, applied, backup, previous))
  return false
}

type Applied = {
  readonly label: string
  readonly backup: string
  readonly managed: boolean
  readonly oldLabels: readonly string[]
  readonly flattened: Flattened | undefined
}

const applyUnderLock = async (
  deps: InstallDeps,
  commit: string,
  flags: InstallFlags,
  progress: Step[],
  previous: string | undefined,
  hold: () => void,
  label: string,
): Promise<Applied> => {
  const { system, origin, places, homePath, out } = deps
  const legacy = legacyInstance(homePath)
  const db = legacy === undefined ? dbPath(homePath) : legacyDbPath(homePath, legacy)
  const lock = legacy === undefined ? hostLockPath(homePath) : legacyLockPath(homePath, legacy)
  const labels = [
    ...new Set([
      label,
      ...legacyLabels(places.launchAgents),
      ...(legacy === undefined ? [] : [legacyLabel(legacy)]),
    ]),
  ]
  const loaded: string[] = []
  for (const l of labels) if (await isLoaded(system, l)) loaded.push(l)
  if (loaded.length === 0 && isLocked(lock))
    throw new UserError(
      'the host runs in the foreground, outside launchd; stop it and run the update again',
    )
  const plistLabels = labels.filter((l) => existsSync(plistPathOf(places, l)))
  const stray = loaded.filter((l) => !plistLabels.includes(l))
  if (stray.length > 0)
    throw new UserError(
      [
        `${stray.join(', ')} runs under launchd without a plist, which the update needs to start it again; run this for each and run the update again:`,
        ...stray.map((l) => `  launchctl bootout gui/${process.getuid!()}/${l}`),
      ].join('\n'),
    )

  if (!flags.now) {
    const busy = () => isLocked(lock) && activeTurns(db) > 0
    if (busy()) out('waiting for turns to end')
    if (!(await waitUntil(system, turnWaitMs, turnPollMs, () => !busy())))
      throw new UserError(
        `turns were still running after ${turnWaitMs / 60_000} minutes; try again later, or use --now to interrupt them`,
      )
  }

  hold()
  progress.push({ kind: 'stopped', plistLabels })
  for (const l of loaded) await bootoutAgent(system, l)
  if (!(await waitUntil(system, stopWaitMs, 200, () => !isLocked(lock))))
    throw new Error('the host kept its lock for 30 s after launchctl bootout')
  if (loaded.length > 0) out(`stopped ${loaded.join(', ')}`)

  const backup = createBackup(homePath, db, { now: system.now(), previous, commit })
  progress.push({ kind: 'backedUp', backup })
  out(`backup: ${backup}`)

  const id = await prepareImage(system, join(origin.root, 'packages/agent-runtime/container'), {
    rebuild: flags.rebuildImage,
  })
  mkdirSync(dirname(imageRecordPath(homePath, commit)), { recursive: true })
  writeFileSync(imageRecordPath(homePath, commit), `${id}\n`)
  out(`image: ${id}`)
  const connectorId = await prepareImage(
    system,
    join(origin.root, 'packages/agent-runtime/connector-container'),
    {
      rebuild: flags.rebuildImage,
      tag: connectorImageTag(join(origin.root, 'packages/agent-runtime/connector-container')),
    },
  )
  writeFileSync(`${imageRecordPath(homePath, commit)}.connector`, `${connectorId}\n`)
  out(`connector image: ${connectorId}`)

  let flattened: Flattened | undefined
  if (legacy !== undefined) {
    flattened = { kind: 'flattened', instance: legacy, entries: legacyEntries(homePath, legacy) }
    progress.push(flattened)
    flattenInstance(homePath, legacy)
    out(`moved instance ${legacy} into ${homePath}`)
  }

  progress.push({ kind: 'migrationStarted', backup })
  await migrateHome(homePath)
  out('migrated')
  await migrateStore(openHome(homePath, origin, places, 'open'), places)

  writeWrapper(places)
  switchCurrent(places, origin.root)
  out(`current: ${origin.root}`)
  return {
    label,
    backup,
    managed: plistLabels.length > 0,
    oldLabels: plistLabels.filter((l) => l !== label),
    flattened,
  }
}

const installLocked = async (
  deps: InstallDeps,
  commit: string,
  flags: InstallFlags,
  lock: number,
  hold: () => void,
  label: string,
) => {
  const { places, homePath, out } = deps
  const progress: Step[] = []
  const before = currentCommit(places)
  const previous = before === commit ? previousCommit(places) : before
  let applied: Applied
  try {
    applied = await applyUnderLock(deps, commit, flags, progress, previous, hold, label)
  } catch (e) {
    const { rolledBack, problems } = await rollback(deps, progress)
    release(lock)
    if (e instanceof UserError && !rolledBack) throw e
    throw new Error(
      [
        `update failed: ${e instanceof Error ? e.message : String(e)}`,
        rolledBack ? 'the state before the update is back' : 'nothing was changed',
        ...problems.map((p) => `could not undo: ${p}`),
      ].join('\n'),
      { cause: e },
    )
  }
  release(lock)

  // 流し直しでは前の実行が DB を移行済みなので、移行の前の DB は最初の backup にある。
  const restoreFrom =
    before === commit ? (firstBackupTo(homePath, commit) ?? applied.backup) : applied.backup
  if (applied.managed) {
    if (!(await restartHost(deps, applied, restoreFrom, previous))) return 1
    out('connected')
  }

  const kept = [commit, ...(previous ? [previous] : [])]
  const removed = pruneReleases(places, kept)
  const oldBackups = pruneBackups(homePath, kept)
  if (removed.length + oldBackups.length > 0)
    out(`removed ${removed.length} old releases and ${oldBackups.length} old backups`)
  return 0
}

export const installRelease = async (
  deps: InstallDeps,
  commit: string,
  flags: InstallFlags,
): Promise<number> => {
  const { origin, places, homePath, out } = deps
  if (origin.kind !== 'release' || origin.commit !== commit)
    throw new UserError('__install runs only from the release it installs; use kurumi update')
  if (isUnrecorded(homePath)) throw new UserError(`${homePath} has no owner record`)
  await verifyHostEntry(deps)
  out('the new release starts')
  const label = hostLabel(openHome(homePath, origin, places, 'create').id)

  const lock = takeUpdateLock(homePath)
  if (lock === undefined)
    throw new UserError('a CLI command is changing the home; run the update again when it ends')
  // 状態を変え始めるまでは、シグナルで止まれば錠は OS が手放し、何も変わっていない。
  let unhold: (() => void) | undefined
  const hold = () => {
    unhold = holdSignals(() => deps.err('the update will finish or roll back; wait for it to end'))
  }
  try {
    return await installLocked(deps, commit, flags, lock, hold, label)
  } finally {
    unhold?.()
  }
}
