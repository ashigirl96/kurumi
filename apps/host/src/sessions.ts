import { randomBytes } from 'node:crypto'
import {
  closeSync,
  cpSync,
  constants,
  createReadStream,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { kurumiInstructionsDir } from '@kurumi/agent/image'
import { Option, Predicate, Schema } from 'effect'

export const newId = () => randomBytes(6).toString('hex')

const isSessionId = (id: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)

export const tmpDir = (home: string) => join(home, 'tmp')
export const workDir = (home: string) => join(home, 'work')
export const instructionsDir = (home: string) => join(home, 'etc', 'claude-code')
export const codemodeDir = (home: string) => join(home, 'etc', 'codemode')
const sessionsDir = (home: string) => join(home, 'sessions')
export const sessionDir = (home: string, id: string) => join(sessionsDir(home), id)
export const projectsDir = (home: string, id: string) => join(sessionDir(home, id), 'projects')

/** Host のプロセスがどこで落ちても、古い中身か新しい中身のどちらかになる。一時ファイルは起動のときに消える */
export const writeAtomically = (home: string, path: string, data: string) => {
  const tmp = join(tmpDir(home), `${newId()}.json`)
  mkdirSync(tmpDir(home), { recursive: true, mode: 0o700 })
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, path)
}

export const entries = (dir: string) => {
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
  await Promise.all(
    listSessionIds(home)
      .filter((sid) => !knownSessions.has(sid))
      .map((sid) => removeTree(sessionDir(home, sid))),
  )
  await removeTree(instructionsDir(home))
  cpSync(kurumiInstructionsDir, instructionsDir(home), { recursive: true })
  mkdirSync(workDir(home), { recursive: true, mode: 0o700 })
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

const utf8 = (pieces: readonly Buffer[]) => Buffer.concat(pieces).toString('utf8')

const eachLine = async (
  fd: number,
  visit: (line: string) => 'stop' | undefined,
): Promise<'done' | 'stopped' | 'oversized'> => {
  const input = createReadStream('', { fd })
  let pieces: Buffer[] = []
  let length = 0
  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      let from = 0
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
        if (visit(utf8([...pieces, chunk.subarray(from, nl)])) === 'stop') return 'stopped'
        pieces = []
        length = 0
        from = nl + 1
      }
      pieces.push(chunk.subarray(from))
      length += chunk.length - from
      if (length > maxLineBytes) return 'oversized'
    }
    return visit(utf8(pieces)) === 'stop' ? 'stopped' : 'done'
  } finally {
    input.destroy()
  }
}

const containsUuid = async (fd: number, uuid: string) =>
  (await eachLine(fd, (line) =>
    line.includes(uuid) && Option.getOrUndefined(uuidOf(line))?.uuid === uuid ? 'stop' : undefined,
  )) === 'stopped'

const transcriptLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

const strings = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter(Predicate.isString) : Predicate.isString(value) ? [value] : []

/**
 * CLI は、読んだ Message の uuid を、行の `uuid` のほか、1 つの turn にまとめた送信の `mergedSendUuids`、途中で取り込んだ
 * `queued_command` の `source_uuid` に残す。圧縮の後に積み直した user の行は `sentAsUuid` に、スラッシュコマンドの
 * system の行は `submitUuid` に、停止した turn の印は `droppedPromptUuids` に残す。部分一致では、`parentUuid` のように
 * ほかの欄に載った uuid まで読んだことにしてしまう
 */
const receivedUuids = (line: Record<string, unknown>): readonly string[] => {
  const { type, uuid, mergedSendUuids, sentAsUuid, droppedPromptUuids, submitUuid, attachment } =
    line
  return [
    ...(type === 'user'
      ? [...strings(uuid), ...strings(sentAsUuid), ...strings(droppedPromptUuids)]
      : []),
    ...(type === 'system' ? strings(submitUuid) : []),
    ...strings(mergedSendUuids),
    ...(Predicate.isObject(attachment) && attachment['type'] === 'queued_command'
      ? strings(attachment['source_uuid'])
      : []),
  ]
}

export const unreadOf = async (
  projects: string,
  sessionId: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> => {
  const unread = new Set(ids)
  if (unread.size === 0) return unread
  const fd = openTranscript(projects, sessionId)
  if (fd === 'missing' || fd === 'broken') return new Set()
  const read = await eachLine(fd, (line) => {
    if (line === '') return undefined
    const parsed = transcriptLine(line)
    if (Option.isNone(parsed)) return 'stop'
    for (const uuid of receivedUuids(parsed.value)) unread.delete(uuid)
    return undefined
  }).catch(() => 'unreadable' as const)
  return read === 'done' ? unread : new Set()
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
