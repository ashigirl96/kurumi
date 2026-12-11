import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openKurumiDb } from './db/kurumi-db.ts'

test('kurumi.db は Kurumi Home の直下に権限 0600 で作り、開いた接続から読み返すと WAL・FULL・foreign keys ON である', () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-db-'))
  const db = openKurumiDb(home)
  try {
    expect(db.pragmas()).toEqual({ journal_mode: 'wal', synchronous: 'full', foreign_keys: 'on' })
    expect(statSync(join(home, 'kurumi.db')).mode & 0o777).toBe(0o600)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Session の会話記録の最新の位置は、時計が戻って後の Run の開始時刻が前の Run より早くても、Run を始めた順で決まる', () => {
  const home = mkdtempSync(join(tmpdir(), 'kurumi-db-'))
  const db = openKurumiDb(home)
  try {
    const sessionId = crypto.randomUUID()
    db.acceptMessage({
      sessionId,
      newSessionAgentId: db.defaultAgentId(),
      id: crypto.randomUUID(),
      text: 'hi',
      now: 1_000,
    })
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()]
    const [firstUuid, secondUuid] = [crypto.randomUUID(), crypto.randomUUID()]
    const finish = (runId: string, lastUuid: string, finishedAt: number) =>
      db.finishRun({
        runId,
        status: { _tag: 'succeeded' },
        finishedAt,
        lastUuid,
        detail: { events: [], toolCalls: [] },
        unread: new Set(),
      })
    db.beginRun({ runId: first, sessionId, sent: [], now: 10_000 })
    finish(first, firstUuid, 10_500)
    expect(db.latestUuid(sessionId)).toBe(firstUuid)
    db.beginRun({ runId: second, sessionId, sent: [], now: 5_000 })
    finish(second, secondUuid, 5_500)
    expect(db.latestUuid(sessionId)).toBe(secondUuid)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
