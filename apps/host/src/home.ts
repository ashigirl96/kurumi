import { randomBytes } from 'node:crypto'
import {
  closeSync,
  cpSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { kurumiInstructionsDir } from '@kurumi/agent/image'
import { Predicate } from 'effect'

import { migrateWork } from './migrate-work.ts'
import { ensureRealDir } from './real-dir.ts'

const isSessionId = (id: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)

export const tmpDir = (home: string) => join(home, 'tmp')
export const agentHomeDir = (home: string) => join(home, 'agent')
export const instructionsDir = (home: string) => join(home, 'etc', 'claude-code')
export const codemodeDir = (home: string) => join(home, 'etc', 'codemode')
const sessionsDir = (home: string) => join(home, 'sessions')
export const sessionDir = (home: string, id: string) => join(sessionsDir(home), id)
export const projectsDir = (home: string, id: string) => join(sessionDir(home, id), 'projects')
export const sessionWorkspaceDir = (home: string, id: string) =>
  join(sessionDir(home, id), 'workspace')
export const runTmpDir = (home: string, runId: string) => join(tmpDir(home), 'runs', runId)
export const caDir = (home: string) => join(home, 'ca')
export const kurumiDbPath = (home: string) => join(home, 'kurumi.db')
export const hostLockPath = (home: string) => join(home, 'host.lock')

/** Host のプロセスがどこで落ちても、古い中身か新しい中身のどちらかになる。一時ファイルは起動のときに消える */
export const writeAtomically = (home: string, path: string, data: string) => {
  const tmp = join(tmpDir(home), `${randomBytes(6).toString('hex')}.json`)
  mkdirSync(tmpDir(home), { recursive: true, mode: 0o700 })
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, path)
}

const entries = (dir: string) => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export const listSessionIds = (home: string) => entries(sessionsDir(home)).filter(isSessionId)

/** リンクを開かない `O_NOFOLLOW` で開いたディレクトリだけを変えるので、Agent が置いたリンクの先の権限は変わらない */
const allowRemoving = (dir: string) => {
  let fd: number
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch {
    return
  }
  try {
    fchmodSync(fd, (fstatSync(fd).mode & 0o7777) | 0o700)
  } finally {
    closeSync(fd)
  }
  for (const e of readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory()) allowRemoving(join(dir, e.name))
}

/**
 * Bun の再帰の削除はリンクを辿らずリンクそのものを消すので、Agent が置いたリンクの先は消えない。
 * Agent は Host の uid で動くので、書き込みを許さずに残したディレクトリも Host が許し直して消せる
 */
export const removeTree = (path: string) =>
  rm(path, { recursive: true, force: true }).catch(() => {
    allowRemoving(path)
    return rm(path, { recursive: true, force: true })
  })

/** 行を消す前に呼ぶ。用意できないときに Session を消しかけにしないため */
export const prepareRemoval = (home: string) =>
  mkdirSync(tmpDir(home), { recursive: true, mode: 0o700 })

export const removeSessionDir = async (home: string, id: string) => {
  const trash = join(tmpDir(home), `removed-${id}`)
  try {
    renameSync(sessionDir(home, id), trash)
  } catch (e) {
    if (Predicate.hasProperty(e, 'code') && e.code === 'ENOENT') return
    throw e
  }
  await removeTree(trash).catch(() => undefined)
}

export const recover = async (home: string, knownSessions: ReadonlySet<string>) => {
  await removeTree(tmpDir(home))
  mkdirSync(tmpDir(home), { mode: 0o700 })
  await Promise.all(
    listSessionIds(home)
      .filter((sid) => !knownSessions.has(sid))
      .map((sid) => removeTree(sessionDir(home, sid))),
  )
  await removeTree(instructionsDir(home))
  cpSync(kurumiInstructionsDir, instructionsDir(home), { recursive: true })
  migrateWork(
    home,
    agentHomeDir(home),
    listSessionIds(home).map((sid) => projectsDir(home, sid)),
  )
}

/** Run と Shell を始めるたびに呼ぶ。`.claude/` が無いと Agent はエラーを出さずにユーザーの設定を読まないので、Host が必ず作る。`sessionId` を省くと Session の作業場所は作らない */
export const prepareAgentHome = (home: string, sessionId: string | undefined) => {
  const agent = agentHomeDir(home)
  if (sessionId !== undefined)
    mkdirSync(sessionDir(home, sessionId), { recursive: true, mode: 0o700 })
  for (const path of [
    agent,
    join(agent, '.claude'),
    join(agent, 'workspace'),
    join(agent, 'session'),
    join(agent, '.codemode'),
    ...(sessionId === undefined ? [] : [sessionWorkspaceDir(home, sessionId)]),
  ])
    ensureRealDir(path)
}
