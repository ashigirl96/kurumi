import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { Run } from '@kurumi/host-api'
import { Schema } from 'effect'

import { entries, listSessionIds, sessionDir } from './sessions.ts'

class ImportError extends Error {}

/** JSON の Run の記録は、`prompt` と、成功した Run の `result` を持っていた */
const LegacyStatus = Schema.Union([
  Schema.TaggedStruct('running', {}),
  Schema.TaggedStruct('succeeded', { result: Schema.String }),
  Schema.TaggedStruct('failed', { reason: Schema.String }),
  Schema.TaggedStruct('interrupted', { by: Schema.Literals(['user', 'host']) }),
])

const LegacyRun = Schema.Struct({
  id: Run.fields.id,
  prompt: Schema.String,
  sessionId: Run.fields.sessionId,
  startedAt: Run.fields.startedAt,
  finishedAt: Run.fields.finishedAt,
  status: LegacyStatus,
  events: Run.fields.events,
  toolCalls: Run.fields.toolCalls,
  uuid: Schema.optional(Schema.String),
  seq: Schema.optional(Schema.Number),
})
export type LegacyRun = typeof LegacyRun.Type

const decode = Schema.decodeUnknownSync(LegacyRun)

const readRecord = (path: string, sessionId: string): LegacyRun => {
  const reject = (reason: string): never => {
    throw new ImportError(`${path}: ${reason}`)
  }
  let json: unknown
  try {
    json = JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    return reject(`unreadable: ${e instanceof Error ? e.message : String(e)}`)
  }
  let run: LegacyRun
  try {
    run = decode(json)
  } catch (e) {
    return reject(`not a Run record: ${e instanceof Error ? e.message : String(e)}`)
  }
  return run.sessionId === sessionId
    ? run
    : reject(`the record belongs to session ${run.sessionId}, not to the directory it is in`)
}

/** `seq` の無い記録は、どの番号の Run よりも前に始めている。古い記録の並びを、時計が戻っていても実行した順に保つ */
const seqOf = (r: LegacyRun) => r.seq ?? 0

export const readLegacyRuns = (home: string): LegacyRun[] => {
  const records = new Map<string, { run: LegacyRun; path: string }>()
  for (const sid of listSessionIds(home)) {
    const dir = sessionDir(home, sid)
    if (!statSync(dir).isDirectory()) continue
    const names = entries(join(dir, 'runs')).filter((n) => n.endsWith('.json'))
    if (names.length === 0)
      throw new ImportError(
        `${dir}: the session has no Run record, and removing the directories of sessions that are not in kurumi.db would delete its transcript`,
      )
    for (const name of names) {
      const path = join(dir, 'runs', name)
      const run = readRecord(path, sid)
      const same = records.get(run.id)
      if (same) throw new ImportError(`${path}: Run ${run.id} is also recorded in ${same.path}`)
      records.set(run.id, { run, path })
    }
  }
  return [...records.values()]
    .map((r) => r.run)
    .toSorted((a, b) => seqOf(a) - seqOf(b) || a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1))
}
