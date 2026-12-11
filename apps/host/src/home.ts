import {
  closeSync,
  cpSync,
  constants,
  existsSync,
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
const legacyAgentHomeDir = (home: string) => join(home, 'agent')
const agentsDir = (home: string) => join(home, 'agents')
/** 置き場は Agent を作った 1 回ごとの識別子で決め、名前では決めない。同じ名前で作り直した Agent に届かないため */
export const agentHomeDir = (home: string, agentId: string) => join(agentsDir(home), agentId)
export const instructionsDir = (home: string) => join(home, 'etc', 'claude-code')
const sessionsDir = (home: string) => join(home, 'sessions')
export const sessionDir = (home: string, id: string) => join(sessionsDir(home), id)
export const projectsDir = (home: string, id: string) => join(sessionDir(home, id), 'projects')
export const sessionWorkspaceDir = (home: string, id: string) =>
  join(sessionDir(home, id), 'workspace')
export const runTmpDir = (home: string, runId: string) => join(tmpDir(home), 'runs', runId)
export const caDir = (home: string) => join(home, 'ca')
export const kurumiDbPath = (home: string) => join(home, 'kurumi.db')
export const hostLockPath = (home: string) => join(home, 'host.lock')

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

/**
 * Agent の置き場（Agent Home と、その Agent の Session の置き場）を、元の場所から tmp へ動かしてから消す。
 * 動かさずに消すと、同じ名前で作り直した Agent の置き場に、残ったコンテナの mount が重なって見えかねない。
 * 何度呼んでも同じ終わりに着く。途中で落ちても、tmp は起動のたびに空にされる
 */
export const removeAgentStorage = async (
  home: string,
  agentId: string,
  sessionIds: readonly string[],
) => {
  prepareRemoval(home)
  const trash = join(tmpDir(home), `removed-agent-${agentId}`)
  try {
    renameSync(agentHomeDir(home, agentId), trash)
  } catch (e) {
    if (!(Predicate.hasProperty(e, 'code') && e.code === 'ENOENT')) throw e
  }
  await removeTree(trash)
  for (const id of sessionIds) await removeSessionDir(home, id)
}

/** Run の Action の案内を重ねる先。Docker は読み取り専用の mount の中に作れないので、空のファイルを置く */
export const prepareActionGuideMount = (instructions: string) => {
  const rules = join(instructions, '.claude', 'rules')
  mkdirSync(rules, { recursive: true })
  writeFileSync(join(rules, 'kurumi-actions.md'), '')
}

/** 共有だった Agent Home を `default` の置き場へ 1 回の名前替えで移す。移す先が既にあれば、どちらも消さずに断る */
const moveLegacyAgentHome = (home: string, defaultAgentId: string) => {
  const from = legacyAgentHomeDir(home)
  const to = agentHomeDir(home, defaultAgentId)
  if (!existsSync(from)) return
  if (existsSync(to))
    throw new Error(
      `${to} already exists, so the Agent Home ${from} cannot move there; remove one of them after checking which one to keep`,
    )
  mkdirSync(agentsDir(home), { recursive: true, mode: 0o700 })
  renameSync(from, to)
}

export const recover = async (
  home: string,
  knownSessions: ReadonlySet<string>,
  defaultAgentId: string,
) => {
  await removeTree(tmpDir(home))
  mkdirSync(tmpDir(home), { mode: 0o700 })
  await Promise.all(
    listSessionIds(home)
      .filter((sid) => !knownSessions.has(sid))
      .map((sid) => removeTree(sessionDir(home, sid))),
  )
  // Codemode の設定は Run と Shell ごとに tmp に作るので、Host 全体の置き場は要らない
  await removeTree(join(home, 'etc', 'codemode'))
  await removeTree(instructionsDir(home))
  cpSync(kurumiInstructionsDir, instructionsDir(home), { recursive: true })
  prepareActionGuideMount(instructionsDir(home))
  const moved =
    !existsSync(legacyAgentHomeDir(home)) && existsSync(agentHomeDir(home, defaultAgentId))
  migrateWork(
    home,
    moved ? agentHomeDir(home, defaultAgentId) : legacyAgentHomeDir(home),
    listSessionIds(home).map((sid) => projectsDir(home, sid)),
  )
  moveLegacyAgentHome(home, defaultAgentId)
}

/** `.claude/` が無いと Agent はエラーを出さずにユーザーの設定を読まないので、Host が必ず作る */
export const prepareAgentHome = (home: string, agentId: string, sessionId: string | undefined) => {
  const agent = agentHomeDir(home, agentId)
  mkdirSync(agentsDir(home), { recursive: true, mode: 0o700 })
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
