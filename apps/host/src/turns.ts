import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'

import { unfinishedTurnStates } from '@kurumi/agent-runtime/schema'

const unfinished = unfinishedTurnStates.map((s) => `'${s}'`).join(', ')

/** 表がまだ無い DB には、実行中のターンも無い。 */
export const activeTurns = (dbPath: string) => {
  if (!existsSync(dbPath)) return 0
  const db = new Database(dbPath, { readonly: true })
  try {
    const row = db
      .query<{ n: number }, []>(`SELECT count(*) AS n FROM turns WHERE state IN (${unfinished})`)
      .get()
    return row?.n ?? 0
  } catch (e) {
    if (e instanceof Error && e.message.includes('no such table')) return 0
    throw e
  } finally {
    db.close()
  }
}
