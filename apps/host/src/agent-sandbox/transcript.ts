import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync } from 'node:fs'
import { join } from 'node:path'

import { transcriptDirName } from '@kurumi/agent/sandbox'
import { Option, Predicate, Schema } from 'effect'

export type Start = { readonly resume: string } | { readonly sessionId: string }

const uuidOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ uuid: Schema.String })),
)

/** O_NONBLOCK は、Agent が置いた FIFO で Host が止まらないためにある */
const openTranscript = (projects: string, sessionId: string): number | 'missing' | 'broken' => {
  try {
    for (const dir of [projects, join(projects, transcriptDirName)])
      if (!lstatSync(dir).isDirectory()) return 'broken'
    const fd = openSync(
      join(projects, transcriptDirName, `${sessionId}.jsonl`),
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
