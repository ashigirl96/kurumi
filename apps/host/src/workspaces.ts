import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { Run } from '@kurumi/host-api'
import { Option, Predicate, Schema } from 'effect'

/** Workspace と Run の ID の形。API から来た ID は、この形を確かめてからパスに使う */
export const newId = () => randomBytes(6).toString('hex')
const isId = (id: string) => /^[0-9a-f]{12}$/.test(id)

const WorkspaceFile = Schema.Struct({ createdAt: Schema.Number, sessionId: Schema.String })

/** `uuid` は、その Run で最後に流れた assistant のメッセージのもので、Host の中だけで使う */
export const RunRecord = Schema.Struct({ ...Run.fields, uuid: Schema.optional(Schema.String) })
export type RunRecord = typeof RunRecord.Type

const decodeWorkspace = Schema.decodeUnknownOption(Schema.fromJsonString(WorkspaceFile))
const decodeRun = Schema.decodeUnknownOption(Schema.fromJsonString(RunRecord))
const encodeRun = Schema.encodeSync(Schema.fromJsonString(RunRecord))

export const tmpDir = (home: string) => join(home, 'tmp')
const workspacesDir = (home: string) => join(home, 'workspaces')
const workspaceDir = (home: string, id: string) => join(workspacesDir(home), id)
const filesDir = (home: string, id: string) => join(workspaceDir(home, id), 'files')
export const projectsDir = (home: string, id: string, sessionId: string) =>
  join(workspaceDir(home, id), 'sessions', sessionId, 'projects')

/** Host のプロセスがどこで落ちても、古い中身か新しい中身のどちらかになる。一時ファイルは起動のときに消える */
const writeAtomically = (home: string, path: string, data: string) => {
  const tmp = join(tmpDir(home), `${newId()}.json`)
  mkdirSync(tmpDir(home), { recursive: true, mode: 0o700 })
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, path)
}

export type StoredWorkspace = {
  readonly id: string
  readonly createdAt: number
  readonly sessionId: string
  readonly files: string
}

/** 揃えてから名前を変えて置くので、作る途中で落ちても半端な Workspace は一覧に出ない */
export const createWorkspace = (home: string): StoredWorkspace => {
  const id = newId()
  const staging = join(tmpDir(home), `workspace-${id}`)
  for (const d of ['files', 'sessions', 'runs'])
    mkdirSync(join(staging, d), { recursive: true, mode: 0o700 })
  const file = { createdAt: Date.now(), sessionId: crypto.randomUUID() }
  writeFileSync(join(staging, 'workspace.json'), JSON.stringify(file), { mode: 0o600 })
  mkdirSync(workspacesDir(home), { recursive: true, mode: 0o700 })
  renameSync(staging, workspaceDir(home, id))
  return { id, ...file, files: filesDir(home, id) }
}

const readText = (path: string) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

export const readWorkspace = (home: string, id: string): StoredWorkspace | undefined => {
  if (!isId(id)) return undefined
  return Option.getOrUndefined(
    Option.map(decodeWorkspace(readText(join(workspaceDir(home, id), 'workspace.json'))), (f) => ({
      id,
      ...f,
      files: filesDir(home, id),
    })),
  )
}

const entries = (dir: string) => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export const listWorkspaces = (home: string) =>
  entries(workspacesDir(home)).flatMap((id) => readWorkspace(home, id) ?? [])

export const readRuns = (home: string, workspaceId: string) => {
  const dir = join(workspaceDir(home, workspaceId), 'runs')
  return entries(dir).flatMap((name) =>
    Option.toArray(decodeRun(readFileSync(join(dir, name), 'utf8'))),
  )
}

export const writeRun = (home: string, run: RunRecord) =>
  writeAtomically(
    home,
    join(workspaceDir(home, run.workspaceId), 'runs', `${run.id}.json`),
    encodeRun(run),
  )

/** Agent が置いたリンクの先は消さない。Bun の再帰の削除はリンクそのものだけを消す（#352 の P12） */
const removeInactiveSessions = (home: string, ws: StoredWorkspace) => {
  const sessions = join(workspaceDir(home, ws.id), 'sessions')
  for (const sid of entries(sessions))
    if (sid !== ws.sessionId) rmSync(join(sessions, sid), { recursive: true, force: true })
}

/**
 * 有効な Session は `workspace.json` だけで決まるので、名前を変えた時点で切り替わる。
 * その後に落ちても、古い Session のディレクトリは次の起動で消える
 */
export const resetSession = (home: string, ws: StoredWorkspace): StoredWorkspace => {
  const reset = { ...ws, sessionId: crypto.randomUUID() }
  writeAtomically(
    home,
    join(workspaceDir(home, ws.id), 'workspace.json'),
    JSON.stringify({ createdAt: ws.createdAt, sessionId: reset.sessionId }),
  )
  removeInactiveSessions(home, reset)
  return reset
}

/**
 * `tmp/` へ名前を変えた時点で一覧から消え、消し残しは起動のときに `tmp/` ごと消える。
 * 再帰の削除は Agent が置いたリンクの先を辿らず、リンクそのものを消す
 */
export const removeWorkspace = async (home: string, id: string) => {
  const trash = join(tmpDir(home), `removed-${id}`)
  mkdirSync(tmpDir(home), { recursive: true, mode: 0o700 })
  renameSync(workspaceDir(home, id), trash)
  await rm(trash, { recursive: true, force: true }).catch(() => undefined)
}

/**
 * 起動のときに、落ちた Host が残したものを片付ける。Run は再実行しない。
 * 今までの v2 の `<Kurumi Home>/runs/` には触れない
 */
export const recover = (home: string) => {
  rmSync(tmpDir(home), { recursive: true, force: true })
  for (const ws of listWorkspaces(home)) {
    removeInactiveSessions(home, ws)
    for (const run of readRuns(home, ws.id))
      if (run.status._tag === 'running')
        writeRun(home, { ...run, status: { _tag: 'interrupted', by: 'host' } })
  }
}

export type Start = { readonly resume: string } | { readonly sessionId: string }

const uuidOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ uuid: Schema.String })),
)

/**
 * Agent が書ける会話記録を、リンクを辿らずに開く。途中のディレクトリも会話記録もリンクなら開かない。
 * O_NONBLOCK は、Agent が置いた FIFO で Host が止まらないためにある
 */
const openTranscript = (projects: string, sessionId: string): number | 'missing' | 'broken' => {
  try {
    for (const dir of [projects, join(projects, '-work')])
      if (!lstatSync(dir).isDirectory()) return 'broken'
    const fd = openSync(
      join(projects, '-work', `${sessionId}.jsonl`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    if (fstatSync(fd).isFile()) return fd
    closeSync(fd)
    return 'broken'
  } catch (e) {
    return Predicate.hasProperty(e, 'code') && e.code === 'ENOENT' ? 'missing' : 'broken'
  }
}

const containsUuid = async (fd: number, uuid: string) => {
  const input = createReadStream('', { fd })
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity }))
      if (line.includes(uuid) && Option.getOrUndefined(uuidOf(line))?.uuid === uuid) return true
    return false
  } finally {
    input.destroy()
  }
}

/**
 * Session の次の Run の始め方を、前の Run の最後の `uuid` と会話記録から決める。
 * `undefined` は会話記録の消失で、Agent が前の会話を知らないまま黙って答えないよう、Run を始めない
 */
export const startOf = async (
  projects: string,
  sessionId: string,
  uuid: string | undefined,
): Promise<Start | undefined> => {
  const fd = openTranscript(projects, sessionId)
  if (fd === 'broken') return undefined
  if (uuid === undefined) {
    if (fd === 'missing') return { sessionId }
    closeSync(fd)
    return { resume: sessionId }
  }
  return fd !== 'missing' && (await containsUuid(fd, uuid)) ? { resume: sessionId } : undefined
}
