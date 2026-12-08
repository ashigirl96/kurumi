import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { makeInbox, userMessage } from '@kurumi/agent/agent'
import type { Credential, HostPortKey } from '@kurumi/connections/model'
import type { ToolCall } from '@kurumi/host-api'
import { Effect, Exit, Fiber } from 'effect'

import { writeCodemodeFiles } from './codemode.ts'
import { newId } from './db.ts'
import { executeRun } from './execution/run.ts'
import { projectsDir, recover, removeTree } from './home.ts'
import { makeRunTags } from './internal-api.ts'
import { type Start, unreadOf } from './transcript.ts'

const token = process.env['CLAUDE_REAL_TOKEN']

type Row = {
  readonly type?: string
  readonly uuid?: string
  readonly mergedSendUuids?: readonly string[]
  readonly attachment?: { readonly type?: string; readonly source_uuid?: string }
  readonly message?: { readonly content?: unknown }
}

const until = async (done: () => boolean, ms = 120_000) => {
  for (const start = Date.now(); !done(); await Bun.sleep(50))
    if (Date.now() - start > ms) throw new Error('timed out')
}

const withHome = async (use: (home: string) => Promise<void>) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-real-agent-')))
  try {
    await recover(home, new Set())
    writeCodemodeFiles(home, [], [])
    await use(home)
  } finally {
    await removeTree(home)
  }
}

const credentials = new Map<HostPortKey, Credential>([
  [
    'api.anthropic.com:443',
    {
      connection: 'anthropic',
      attach: { kind: 'header', header: 'authorization', prefix: 'Bearer ' },
      secret: token ?? '',
    },
  ],
])

const startAgent = (home: string, sessionId: string, start: Start) => {
  const inbox = makeInbox()
  const results: SDKResultMessage[] = []
  let calls: readonly ToolCall[] = []
  let interrupt: (() => Promise<boolean>) | undefined
  const fiber = Effect.runFork(
    executeRun({
      home,
      id: newId(),
      sessionId,
      inbox,
      projectsDir: projectsDir(home, sessionId),
      start,
      credentials,
      deniedHosts: new Set(),
      internalApi: { url: 'http://127.0.0.1:1', tags: makeRunTags(), access: 'all' },
      onEvent: () => {},
      onToolCalls: (update) => {
        calls = update(calls)
      },
      onUuid: () => {},
      onResult: (result) => results.push(result),
      onSpawn: () => {},
      onAgentEnd: () => {},
      onSandboxGone: () => {},
      onInterrupt: (i) => {
        interrupt = i
      },
    }),
  )
  return {
    inbox,
    results,
    toolStarted: () => calls.length > 0,
    interrupt: () => interrupt!(),
    finished: () => Effect.runPromise(Fiber.await(fiber)),
    close: () => Effect.runPromise(Fiber.interrupt(fiber)),
  }
}

const transcriptRows = (home: string, sessionId: string): Row[] =>
  readFileSync(join(projectsDir(home, sessionId), '-work', `${sessionId}.jsonl`), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))

const placesOf = (rows: readonly Row[], uuid: string) => ({
  user: rows.some((r) => r.type === 'user' && r.uuid === uuid),
  merged: rows.some((r) => r.mergedSendUuids?.includes(uuid) === true),
  queued: rows.some(
    (r) => r.attachment?.type === 'queued_command' && r.attachment.source_uuid === uuid,
  ),
})

const received = (rows: readonly Row[], uuid: string) =>
  Object.values(placesOf(rows, uuid)).some(Boolean)

const answered = (results: readonly SDKResultMessage[]) =>
  results.flatMap((r) => r.user_message_uuids ?? [])

const sleeps = (seconds: number) =>
  `Run \`sleep ${seconds} && echo slept\` with the Bash tool, then reply with exactly: done`

const bashCalls = (rows: readonly Row[], needle: string) =>
  rows.filter(
    (r) =>
      r.type === 'assistant' &&
      JSON.stringify(r.message?.content).includes('"name":"Bash"') &&
      JSON.stringify(r.message?.content).includes(needle),
  ).length

test.skipIf(token === undefined)(
  "priority: 'next' の Message は、実行中のツールが終わった区切りで今のターンに取り込まれ、result は 1 つで user_message_uuids が両方を持ち、会話記録に両方の uuid が残る",
  () =>
    withHome(async (home) => {
      const sessionId = crypto.randomUUID()
      const [first, second] = [crypto.randomUUID(), crypto.randomUUID()]
      const agent = startAgent(home, sessionId, { sessionId })
      agent.inbox.push(userMessage(first, `${sleeps(8)}. Put the word first-done in the reply.`))
      await until(agent.toolStarted)
      agent.inbox.push(userMessage(second, 'Also put the word second-done in the reply.', 'next'))
      await until(() => agent.results.length > 0)
      agent.inbox.end()
      expect(Exit.isSuccess(await agent.finished())).toBe(true)

      expect(agent.results).toHaveLength(1)
      expect(agent.results[0]!.user_message_uuids).toEqual(expect.arrayContaining([first, second]))
      const reply = agent.results[0]!.subtype === 'success' ? agent.results[0]!.result : ''
      expect(reply).toContain('second-done')
      const rows = transcriptRows(home, sessionId)
      expect(placesOf(rows, first).user).toBe(true)
      expect(placesOf(rows, second).queued).toBe(true)
    }),
  600_000,
)

test.skipIf(token === undefined)(
  '送った uuid は、会話記録の user の uuid、mergedSendUuids、queued_command の source_uuid に残り、Host の照合は 4 つとも読まれたと数える',
  () =>
    withHome(async (home) => {
      const sessionId = crypto.randomUUID()
      const [a, b, c, d] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ]
      const agent = startAgent(home, sessionId, { sessionId })
      agent.inbox.push(userMessage(a, sleeps(6)))
      await until(agent.toolStarted)
      // 'next' はツールの区切りで今のターンに取り込まれ、続けて積んだ 'later' の 2 通は、次の 1 つのターンにまとまる
      agent.inbox.push(userMessage(b, 'Also put the word two in the reply.', 'next'))
      agent.inbox.push(userMessage(c, 'Reply with exactly: three', 'later'))
      agent.inbox.push(userMessage(d, 'Reply with exactly: four', 'later'))
      await until(() => answered(agent.results).length >= 4)
      agent.inbox.end()
      await agent.finished()

      expect(agent.results.map((r) => r.user_message_uuids)).toEqual([
        [a, b],
        [c, d],
      ])
      const rows = transcriptRows(home, sessionId)
      expect(placesOf(rows, a).user).toBe(true)
      expect(placesOf(rows, b).queued).toBe(true)
      expect(placesOf(rows, c).merged).toBe(true)
      expect(placesOf(rows, d).user).toBe(true)
      expect(await unreadOf(projectsDir(home, sessionId), sessionId, [a, b, c, d])).toEqual(
        new Set(),
      )
    }),
  600_000,
)

test.skipIf(token === undefined)(
  '入力を終えると、CLI は列に残った Message を処理しきってから終わる',
  () =>
    withHome(async (home) => {
      const sessionId = crypto.randomUUID()
      const [first, second] = [crypto.randomUUID(), crypto.randomUUID()]
      const agent = startAgent(home, sessionId, { sessionId })
      agent.inbox.push(userMessage(first, `${sleeps(6)}. Put the word first-done in the reply.`))
      await until(agent.toolStarted)
      agent.inbox.push(userMessage(second, 'Put the word second-done in the reply.', 'next'))
      agent.inbox.end()
      expect(Exit.isSuccess(await agent.finished())).toBe(true)

      expect(answered(agent.results)).toEqual(expect.arrayContaining([first, second]))
      const reply = agent.results.map((r) => (r.subtype === 'success' ? r.result : '')).join('\n')
      expect(reply).toContain('second-done')
    }),
  600_000,
)

const stoppedMidTool = async (home: string, how: 'interrupt' | 'close') => {
  const sessionId = crypto.randomUUID()
  const [first, second] = [crypto.randomUUID(), crypto.randomUUID()]
  const agent = startAgent(home, sessionId, { sessionId })
  agent.inbox.push(userMessage(first, sleeps(90)))
  await until(agent.toolStarted)
  agent.inbox.push(userMessage(second, 'Reply with exactly: queued-two', 'next'))
  await Bun.sleep(2000)
  if (how === 'interrupt') {
    expect(await agent.interrupt()).toBe(true)
    agent.inbox.end()
    await agent.finished()
  } else await agent.close()
  return { sessionId, first, second, agent }
}

const resumedAfterStop = async (
  home: string,
  stopped: Awaited<ReturnType<typeof stoppedMidTool>>,
) => {
  const third = crypto.randomUUID()
  const agent = startAgent(home, stopped.sessionId, { resume: stopped.sessionId })
  agent.inbox.push(userMessage(third, 'Reply with exactly: three'))
  await until(() => agent.results.length > 0)
  agent.inbox.end()
  await agent.finished()
  const rows = transcriptRows(home, stopped.sessionId)
  expect(agent.results).toHaveLength(1)
  expect(agent.results[0]!.user_message_uuids).toEqual([third])
  expect(agent.results[0]!.subtype === 'success' ? agent.results[0]!.result : '').not.toContain(
    'queued-two',
  )
  expect(rows.filter((r) => r.type === 'user' && r.uuid === stopped.first)).toHaveLength(1)
  expect(bashCalls(rows, 'sleep 90')).toBe(1)
  expect(JSON.stringify(rows.filter((r) => r.type === 'assistant'))).not.toContain('queued-two')
  return rows
}

test.skipIf(token === undefined)(
  'interrupt({ cancelQueued: true }) は列の Message を取り消し、その uuid は会話記録にも result にも残らず、resume しても中断したターンも列の Message も再実行されない',
  () =>
    withHome(async (home) => {
      const stopped = await stoppedMidTool(home, 'interrupt')
      const rows = transcriptRows(home, stopped.sessionId)
      expect(received(rows, stopped.second)).toBe(false)
      expect(answered(stopped.agent.results)).not.toContain(stopped.second)
      expect(placesOf(rows, stopped.first).user).toBe(true)
      expect(
        readFileSync(
          join(projectsDir(home, stopped.sessionId), '-work', `${stopped.sessionId}.jsonl`),
          'utf8',
        ),
      ).toContain('[Request interrupted by user')

      const resumed = await resumedAfterStop(home, stopped)
      expect(received(resumed, stopped.second)).toBe(false)
    }),
  600_000,
)

test.skipIf(token === undefined)(
  'close() で止めた CLI の列の Message も、resume で再実行されず、中断したターンも再実行されない',
  () =>
    withHome(async (home) => {
      const stopped = await stoppedMidTool(home, 'close')
      await resumedAfterStop(home, stopped)
    }),
  600_000,
)
