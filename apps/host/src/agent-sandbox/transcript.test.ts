import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { transcriptDirName } from '@kurumi/agent/sandbox'

import { startOf, unreadOf } from './transcript.ts'

const sessionId = crypto.randomUUID()
const [a, b, c] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]

let projects: string
const transcript = () => join(projects, transcriptDirName, `${sessionId}.jsonl`)

beforeEach(() => {
  projects = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-transcript-')))
  mkdirSync(join(projects, transcriptDirName))
})
afterEach(() => rmSync(projects, { recursive: true, force: true }))

const write = (...rows: readonly (Record<string, unknown> | string)[]) =>
  writeFileSync(
    transcript(),
    rows.map((r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`).join(''),
  )

const unread = async (...ids: string[]) =>
  [...(await unreadOf(projects, sessionId, ids))].toSorted()

const user = (uuid: string) => ({ type: 'user', uuid, message: { role: 'user', content: 'x' } })

test('会話記録に uuid が無い Message は、読まれていないと確かめられる', async () => {
  write(user(crypto.randomUUID()), { type: 'queue-operation', operation: 'enqueue', content: 'x' })
  expect(await unread(a, b)).toEqual([a, b].toSorted())
})

test('user の行の uuid・mergedSendUuids・queued_command の source_uuid にある Message は、読まれている', async () => {
  write(
    user(a),
    { type: 'user', uuid: crypto.randomUUID(), mergedSendUuids: [b] },
    {
      type: 'attachment',
      uuid: crypto.randomUUID(),
      attachment: { type: 'queued_command', source_uuid: c },
    },
  )
  expect(await unread(a, b, c)).toEqual([])
  expect(await unread(a, b, c, crypto.randomUUID())).toHaveLength(1)
})

test('圧縮の後に積み直した user の行の sentAsUuid、停止した turn の印の droppedPromptUuids、スラッシュコマンドの system の行の submitUuid にある Message は、読まれている', async () => {
  const [d, e, f] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  write(
    { type: 'user', uuid: crypto.randomUUID(), sentAsUuid: d },
    { type: 'user', uuid: crypto.randomUUID(), droppedPromptUuids: [e] },
    { type: 'system', subtype: 'local_command', uuid: crypto.randomUUID(), submitUuid: f },
  )
  expect(await unread(d, e, f)).toEqual([])
})

test('uuid が parentUuid・queue-operation の commandUuid・ほかの種類の行に載っていても、読まれたことにならない', async () => {
  write(
    { type: 'attachment', parentUuid: a, uuid: crypto.randomUUID(), attachment: { type: 'x' } },
    { type: 'queue-operation', operation: 'remove', reason: 'cleared_on_cancel', commandUuid: b },
    { type: 'assistant', uuid: c, sentAsUuid: c, submitUuid: c },
    { type: 'attachment', attachment: { type: 'environment', source_uuid: a } },
  )
  expect(await unread(a, b, c)).toEqual([a, b, c].toSorted())
})

test('空の行は読み飛ばすが、読めない行がどこにあっても、確かめられないので空を返す', async () => {
  writeFileSync(transcript(), `\n${JSON.stringify(user(crypto.randomUUID()))}\n\n`)
  expect(await unread(a)).toEqual([a])

  const bad = ['not json', '[1]', 'null', '"text"', '{"type":"user","uuid":"abc']
  for (const line of bad) {
    write(user(b), line, user(crypto.randomUUID()))
    expect(await unread(a)).toEqual([])
    writeFileSync(transcript(), `${JSON.stringify(user(b))}\n${line}`)
    expect(await unread(a)).toEqual([])
  }
})

test('会話記録が無い・通常のファイルでない・1 行が上限を超えるときは、確かめられないので空を返す', async () => {
  expect(await unread(a)).toEqual([])

  const real = join(projects, 'real.jsonl')
  writeFileSync(real, `${JSON.stringify(user(b))}\n`)
  symlinkSync(real, transcript())
  expect(await unread(a)).toEqual([])
  rmSync(transcript())

  expect(Bun.spawnSync(['mkfifo', transcript()]).exitCode).toBe(0)
  expect(await unread(a)).toEqual([])
  rmSync(transcript())

  writeFileSync(transcript(), `{"a":"${'x'.repeat(33 * 1024 * 1024)}"}\n`)
  expect(await unread(a)).toEqual([])

  rmSync(join(projects, transcriptDirName), { recursive: true })
  expect(await unread(a)).toEqual([])
  writeFileSync(join(projects, transcriptDirName), '')
  expect(await unread(a)).toEqual([])
})

test('照合する Message が無ければ、会話記録を読まずに空を返す', async () => {
  expect(await unread()).toEqual([])
})

const start = (uuid?: string) => startOf(projects, sessionId, uuid)

test('会話記録が無い Session は新しい会話として始まり、uuid を覚えていなければ会話記録があれば続きから始まる', async () => {
  expect(await start()).toEqual({ sessionId })
  write(user(a))
  expect(await start()).toEqual({ resume: sessionId })
})

test('覚えている uuid が会話記録にあれば続きから始まり、無ければ会話記録の消失になる', async () => {
  write(user(a), { type: 'assistant', uuid: b })
  expect(await start(b)).toEqual({ resume: sessionId })
  expect(await start(c)).toBeUndefined()
  rmSync(transcript())
  expect(await start(b)).toBeUndefined()
})

test('リンクに替えられた会話記録と -work は、会話記録の消失になる', async () => {
  const elsewhere = join(projects, 'elsewhere')
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, `${sessionId}.jsonl`), `${JSON.stringify(user(a))}\n`)
  symlinkSync(join(elsewhere, `${sessionId}.jsonl`), transcript())
  expect(await start()).toBeUndefined()
  expect(await start(a)).toBeUndefined()
  rmSync(transcript())

  rmSync(join(projects, transcriptDirName), { recursive: true })
  symlinkSync(elsewhere, join(projects, transcriptDirName))
  expect(await start()).toBeUndefined()
  expect(await start(a)).toBeUndefined()
})

test('改行の無い長すぎる行を含む会話記録は、メモリに載せきらずに会話記録の消失になる', async () => {
  writeFileSync(
    transcript(),
    `${'x'.repeat(64 * 1024 * 1024)}\n${JSON.stringify({ type: 'assistant', uuid: a })}\n`,
  )
  expect(await start(a)).toBeUndefined()
})
