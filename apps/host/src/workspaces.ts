import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  createReadStream,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { Run } from '@kurumi/host-api'
import { Option, Predicate, Schema } from 'effect'

/** Workspace と Run の ID の形。API から来た ID は、この形を確かめてからパスに使う */
export const newId = () => randomBytes(6).toString('hex')
const isId = (id: string) => /^[0-9a-f]{12}$/.test(id)

const WorkspaceFile = Schema.Struct({ createdAt: Schema.Number, sessionId: Schema.String })

/**
 * `uuid` は、その Run で最後に流れた assistant のメッセージのもので、Host の中だけで使う。
 * `seq` は Kurumi Home で Run を始めた順の番号で、時計が戻っても実行した順に並べるためにある
 */
export const RunRecord = Schema.Struct({
  ...Run.fields,
  uuid: Schema.optional(Schema.String),
  seq: Schema.optional(Schema.Number),
})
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

const removeInactiveSessions = async (home: string, ws: StoredWorkspace) => {
  const sessions = join(workspaceDir(home, ws.id), 'sessions')
  for (const sid of entries(sessions))
    if (sid !== ws.sessionId) await removeTree(join(sessions, sid))
}

/** 有効な Session は `workspace.json` だけで決まるので、名前を変えた後に落ちても古い Session のディレクトリは次の起動で消える */
export const resetSession = async (home: string, ws: StoredWorkspace): Promise<StoredWorkspace> => {
  const reset = { ...ws, sessionId: crypto.randomUUID() }
  writeAtomically(
    home,
    join(workspaceDir(home, ws.id), 'workspace.json'),
    JSON.stringify({ createdAt: ws.createdAt, sessionId: reset.sessionId }),
  )
  await removeInactiveSessions(home, reset)
  return reset
}

/** `tmp/` へ名前を変えた時点で一覧から消え、消し残しは起動のときに `tmp/` ごと消える */
export const removeWorkspace = async (home: string, id: string) => {
  const trash = join(tmpDir(home), `removed-${id}`)
  mkdirSync(tmpDir(home), { recursive: true, mode: 0o700 })
  renameSync(workspaceDir(home, id), trash)
  await removeTree(trash).catch(() => undefined)
}

/** 今までの v2 の作業場所は `<Kurumi Home>/runs/` にあるので、起動のときの片付けは `tmp/` と Workspace の中だけを消す */
export const recover = async (home: string) => {
  await removeTree(tmpDir(home))
  for (const ws of listWorkspaces(home)) {
    await removeInactiveSessions(home, ws)
    for (const run of readRuns(home, ws.id))
      if (run.status._tag === 'running')
        writeRun(home, { ...run, status: { _tag: 'interrupted', by: 'host' } })
  }
}

export type Start = { readonly resume: string } | { readonly sessionId: string }

const uuidOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ uuid: Schema.String })),
)

/** O_NONBLOCK は、Agent が置いた FIFO で Host が止まらないためにある */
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

/** 1 行は 1 つのメッセージで、Claude の API は 32 MB を超える要求を受けないので、それより長い行は壊れた会話記録である */
const maxLineBytes = 32 * 1024 * 1024

const containsUuid = async (fd: number, uuid: string) => {
  const input = createReadStream('', { fd })
  const matches = (pieces: readonly Buffer[]) => {
    const line = Buffer.concat(pieces).toString('utf8')
    return line.includes(uuid) && Option.getOrUndefined(uuidOf(line))?.uuid === uuid
  }
  let pieces: Buffer[] = []
  let length = 0
  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      let from = 0
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
        if (matches([...pieces, chunk.subarray(from, nl)])) return true
        pieces = []
        length = 0
        from = nl + 1
      }
      pieces.push(chunk.subarray(from))
      length += chunk.length - from
      if (length > maxLineBytes) return false
    }
    return matches(pieces)
  } finally {
    input.destroy()
  }
}

/** `undefined` は会話記録の消失で、Agent が前の会話を知らないまま黙って答えないよう、Run を始めない */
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
