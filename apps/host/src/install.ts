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

import { removeOldDockerResources, rewriteLedger } from './adopt.ts'
import {
  createBackup,
  firstBackupTo,
  pruneBackups,
  restoreDatabases,
  restoreLedger,
  restoreStore,
} from './backup.ts'
import { migrateStore } from './connection-store.ts'
import { UserError } from './credentials/values.ts'
import { exitCodes } from './exit-codes.ts'
import { type Origin, type Places, isUnrecorded, openHome } from './home.ts'
import { isRunning } from './host-lock.ts'
import { prepareImage } from './image.ts'
import { migrateInstance } from './instances.ts'
import {
  bootoutAgent,
  bootstrapAgent,
  isLoaded,
  labelOf,
  plistPathOf,
  writePlist,
} from './launch-agent.ts'
import { release } from './lock.ts'
import {
  homeRecordPath,
  hostLogPath,
  imageRecordPath,
  instanceDbPath,
  instanceNames,
} from './paths.ts'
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
  | { readonly kind: 'recorded' }
  | { readonly kind: 'stopped'; readonly instances: readonly string[] }
  | { readonly kind: 'backedUp'; readonly backup: string }
  | { readonly kind: 'ledgerRewritten'; readonly backup: string }
  | { readonly kind: 'migrationStarted'; readonly backup: string }

export type Undo =
  | { readonly kind: 'unrecord' }
  | { readonly kind: 'restart'; readonly instances: readonly string[] }
  | { readonly kind: 'restoreLedger'; readonly backup: string }
  | { readonly kind: 'restoreDatabases'; readonly backup: string }

const undoOf = (step: Step): Undo[] => {
  if (step.kind === 'recorded') return [{ kind: 'unrecord' }]
  if (step.kind === 'stopped')
    return step.instances.length > 0 ? [{ kind: 'restart', instances: step.instances }] : []
  if (step.kind === 'ledgerRewritten') return [{ kind: 'restoreLedger', backup: step.backup }]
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
      cmd: [
        join(origin.root, 'bun'),
        '--no-env-file',
        join(origin.root, 'apps/host/src/main.ts'),
        '--instance',
        'kurumi-update-check',
      ],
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
        case 'unrecord':
          rmSync(homeRecordPath(deps.homePath), { force: true })
          break
        case 'restoreLedger':
          restoreLedger(deps.homePath, undo.backup)
          break
        case 'restoreDatabases':
          restoreDatabases(deps.homePath, undo.backup)
          restoreStore(deps.homePath, undo.backup)
          break
        case 'restart':
          for (const name of undo.instances) {
            try {
              await bootstrapAgent(deps.system, deps.places, name)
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

const manualRestore = (
  deps: InstallDeps,
  names: readonly string[],
  backup: string,
  previous?: string,
) =>
  [
    `previous release: ${previous === undefined ? 'none' : join(deps.places.releases, previous)}`,
    `backup: ${backup}`,
    'to go back by hand:',
    ...names.map((n) => `  launchctl bootout gui/${process.getuid!()}/${labelOf(n)}`),
    `  copy ${backup}/credentials.json, ${backup}/connections.db (if it exists) and ${backup}/instances/<name>/kurumi.db over ${deps.homePath} (remove the -wal and -shm files next to each DB; the key file is outside the home and stays)`,
    `  point ${deps.places.current} at the previous release`,
    ...names.map(
      (n) => `  launchctl bootstrap gui/${process.getuid!()} ${plistPathOf(deps.places, n)}`,
    ),
    'writes made after the update released its lock are lost when the backup is copied back',
  ].join('\n')

const restartHosts = async (
  deps: InstallDeps,
  managed: readonly string[],
  backup: string,
  previous: string | undefined,
) => {
  const { system, places, homePath } = deps
  const failed = new Map<string, string>()
  const offsets = new Map<string, number>()
  for (const name of managed) {
    try {
      await writePlist(system, {
        places,
        home: homePath,
        instance: name,
        slackApiBase: process.env.KURUMI_SLACK_API_BASE,
      })
      offsets.set(name, logSize(hostLogPath(homePath, name)))
      await bootstrapAgent(system, places, name)
    } catch (e) {
      failed.set(name, e instanceof Error ? e.message : String(e))
    }
  }
  const waiting = () =>
    managed
      .filter((n) => !failed.has(n))
      .filter((n) => !connected(hostLogPath(homePath, n), offsets.get(n) ?? 0))
  await waitUntil(system, connectWaitMs, 500, () => waiting().length === 0)
  for (const name of waiting()) failed.set(name, `no connection in ${connectWaitMs / 1000} s`)
  for (const [name, why] of failed) {
    await bootoutAgent(system, name)
    deps.err(`instance ${name}: ${why}\nlog: ${hostLogPath(homePath, name)}`)
  }
  if (failed.size > 0) deps.err(manualRestore(deps, managed, backup, previous))
  return failed.size === 0
}

const applyUnderLock = async (
  deps: InstallDeps,
  commit: string,
  flags: InstallFlags,
  progress: Step[],
  previous: string | undefined,
  hold: () => void,
) => {
  const { system, origin, places, homePath, out } = deps
  const instances = instanceNames(homePath)
  const loaded: string[] = []
  const foreground: string[] = []
  for (const name of instances) {
    if (await isLoaded(system, name)) loaded.push(name)
    else if (isRunning(homePath, name)) foreground.push(name)
  }
  if (foreground.length > 0)
    throw new UserError(
      `instance ${foreground.join(', ')} runs in the foreground, outside launchd; stop it and run the update again`,
    )
  // 前の実行が bootout の後で死ぬと launchd には何も残らないので、plist のある Instance を管理下とみなす。
  const managed = instances.filter((n) => existsSync(plistPathOf(places, n)))
  const stray = loaded.filter((n) => !managed.includes(n))
  if (stray.length > 0)
    throw new UserError(
      [
        `instance ${stray.join(', ')} runs under launchd without a plist, which the update needs to start it again; run one of these for each and run the update again:`,
        ...stray.flatMap((n) => [
          `  kurumi launch-agent install ${n}`,
          `  launchctl bootout gui/${process.getuid!()}/${labelOf(n)}`,
        ]),
      ].join('\n'),
    )

  if (!flags.now) {
    const busy = () =>
      instances.filter(
        (n) => isRunning(homePath, n) && activeTurns(instanceDbPath(homePath, n)) > 0,
      )
    if (busy().length > 0) out(`waiting for turns to end: ${busy().join(', ')}`)
    if (!(await waitUntil(system, turnWaitMs, turnPollMs, () => busy().length === 0)))
      throw new UserError(
        `turns were still running after ${turnWaitMs / 60_000} minutes (${busy().join(', ')}); try again later, or use --now to interrupt them`,
      )
  }

  hold()
  if (isUnrecorded(homePath)) {
    progress.push({ kind: 'recorded' })
    openHome(homePath, origin, places, 'adopt')
  }

  progress.push({ kind: 'stopped', instances: managed })
  for (const name of loaded) await bootoutAgent(system, name)
  const released = await waitUntil(system, stopWaitMs, 200, () =>
    loaded.every((n) => !isRunning(homePath, n)),
  )
  if (!released) throw new Error('a host kept its lock for 30 s after launchctl bootout')
  if (loaded.length > 0) out(`stopped ${loaded.join(', ')}`)

  const backup = createBackup(homePath, { now: system.now(), previous, commit })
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
  if (flags.adopt) {
    progress.push({ kind: 'ledgerRewritten', backup })
    rewriteLedger(homePath)
  }

  progress.push({ kind: 'migrationStarted', backup })
  for (const name of instances) {
    await migrateInstance(homePath, name)
    out(`migrated ${name}`)
  }
  // 巻き戻しは、Instance の DB と保管を backup のものに戻す。鍵は backup に無く、巻き戻しでも動かさない。
  await migrateStore(openHome(homePath, origin, places, 'open'), places)

  writeWrapper(places)
  switchCurrent(places, origin.root)
  out(`current: ${origin.root}`)
  return { backup, managed }
}

const installLocked = async (
  deps: InstallDeps,
  commit: string,
  flags: InstallFlags,
  lock: number,
  hold: () => void,
) => {
  const { system, places, homePath, out } = deps
  const progress: Step[] = []
  const before = currentCommit(places)
  const previous = before === commit ? previousCommit(places) : before
  let applied: Awaited<ReturnType<typeof applyUnderLock>>
  try {
    applied = await applyUnderLock(deps, commit, flags, progress, previous, hold)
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

  if (flags.adopt) {
    const left = await removeOldDockerResources(system, instanceNames(homePath))
    for (const p of left) deps.err(`left behind: ${p}`)
  }
  const { backup, managed } = applied
  // 流し直しでは前の実行が DB を移行済みなので、移行の前の DB は最初の backup にある。
  const restoreFrom = before === commit ? (firstBackupTo(homePath, commit) ?? backup) : backup
  if (!(await restartHosts(deps, managed, restoreFrom, previous))) return 1
  for (const name of managed) out(`connected ${name}`)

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
  const adopting = isUnrecorded(homePath)
  if (adopting && !flags.adopt)
    throw new UserError(
      `${homePath} has no owner record; if it is the production home, run kurumi update --adopt`,
    )
  await verifyHostEntry(deps)
  out('the new release starts')
  if (!adopting) openHome(homePath, origin, places, 'create')

  const lock = takeUpdateLock(homePath)
  if (lock === undefined)
    throw new UserError('a CLI command is changing the home; run the update again when it ends')
  // 状態を変え始めるまでは、シグナルで止まれば錠は OS が手放し、何も変わっていない。
  let unhold: (() => void) | undefined
  const hold = () => {
    unhold = holdSignals(() => deps.err('the update will finish or roll back; wait for it to end'))
  }
  try {
    return await installLocked(deps, commit, flags, lock, hold)
  } finally {
    unhold?.()
  }
}
