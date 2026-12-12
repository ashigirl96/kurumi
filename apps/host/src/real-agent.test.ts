import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { transcriptDirName } from '@kurumi/agent/sandbox'
import type { Credential, HostPortKey } from '@kurumi/connections/model'
import type { ToolCall } from '@kurumi/host-api'
import { Effect, Exit, Fiber } from 'effect'

import { dockerSandboxLayer } from './agent-sandbox/docker.ts'
import { type AgentReply, AgentSandbox, type Prompt } from './agent-sandbox/service.ts'
import { unreadOf } from './agent-sandbox/transcript.ts'
import { actionGuideOf, codemodeConfigOf } from './codemode.ts'
import { newId } from './db/kurumi-db.ts'
import { agentHomeDir, projectsDir, recover, removeTree, sessionWorkspaceDir } from './home.ts'

const token = process.env['CLAUDE_REAL_TOKEN']
const agentId = '33333333-3333-4333-8333-333333333333'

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
    await recover(home, new Set(), agentId)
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

const startAgent = async (home: string, sessionId: string, prompts: readonly Prompt[]) => {
  const replies: AgentReply[] = []
  let calls: readonly ToolCall[] = []
  const sandbox = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* AgentSandbox
    }).pipe(Effect.provide(dockerSandboxLayer(home))),
  )
  const agent = sandbox.start({
    runId: newId(),
    sessionId,
    agentId,
    prompts,
    report: (report) => {
      if (report._tag === 'Reply') replies.push(report.reply)
      else if (report._tag === 'ToolCalls') calls = report.toolCalls
    },
  })
  const fiber = Effect.runFork(
    agent.run({
      resume: undefined,
      credentials,
      deniedHosts: new Set(),
      internalApi: { url: 'http://127.0.0.1:1', tag: crypto.randomUUID() },
      codemodeConfig: codemodeConfigOf([]),
      actionGuide: actionGuideOf([], []),
      revoked: new AbortController().signal,
    }),
  )
  return {
    send: agent.send,
    end: agent.end,
    replies,
    toolStarted: () => calls.length > 0,
    interrupt: () => Effect.runPromise(agent.interrupt),
    finished: () => Effect.runPromise(Fiber.await(fiber)),
    close: () => Effect.runPromise(Fiber.interrupt(fiber)),
  }
}

const transcriptRows = (home: string, sessionId: string): Row[] =>
  readFileSync(join(projectsDir(home, sessionId), transcriptDirName, `${sessionId}.jsonl`), 'utf8')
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

const answered = (replies: readonly AgentReply[]) => replies.flatMap((r) => r.answered)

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
      const agent = await startAgent(home, sessionId, [
        { id: first, text: `${sleeps(8)}. Put the word first-done in the reply.` },
      ])
      await until(agent.toolStarted)
      agent.send({ id: second, text: 'Also put the word second-done in the reply.' })
      await until(() => agent.replies.length > 0)
      agent.end()
      expect(Exit.isSuccess(await agent.finished())).toBe(true)

      expect(agent.replies).toHaveLength(1)
      expect(agent.replies[0]!.answered).toEqual(expect.arrayContaining([first, second]))
      expect(agent.replies[0]!.text).toContain('second-done')
      const rows = transcriptRows(home, sessionId)
      expect(placesOf(rows, first).user).toBe(true)
      expect(placesOf(rows, second).queued).toBe(true)
    }),
  600_000,
)

test.skipIf(token === undefined)(
  '送った uuid は、会話記録の user の uuid と queued_command の source_uuid に残り、Host の照合は 4 つとも読まれたと数える',
  () =>
    withHome(async (home) => {
      const sessionId = crypto.randomUUID()
      const [a, b, c, d] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ]
      // mergedSendUuids は優先度 'later' の Message にだけ付き、口は 'later' を送らないので、ここでは作れない
      const agent = await startAgent(home, sessionId, [
        { id: a, text: sleeps(6) },
        { id: b, text: 'Also put the word two in the reply.' },
      ])
      await until(agent.toolStarted)
      agent.send({ id: c, text: 'Reply with exactly: three' })
      await until(() => answered(agent.replies).length >= 3)
      agent.send({ id: d, text: 'Reply with exactly: four' })
      await until(() => answered(agent.replies).length >= 4)
      agent.end()
      await agent.finished()

      expect(answered(agent.replies)).toEqual(expect.arrayContaining([a, b, c, d]))
      const rows = transcriptRows(home, sessionId)
      expect(placesOf(rows, a).user).toBe(true)
      expect(placesOf(rows, b).queued).toBe(true)
      expect(placesOf(rows, c).queued).toBe(true)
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
      const agent = await startAgent(home, sessionId, [
        { id: first, text: `${sleeps(6)}. Put the word first-done in the reply.` },
      ])
      await until(agent.toolStarted)
      agent.send({ id: second, text: 'Put the word second-done in the reply.' })
      agent.end()
      expect(Exit.isSuccess(await agent.finished())).toBe(true)

      expect(answered(agent.replies)).toEqual(expect.arrayContaining([first, second]))
      const reply = agent.replies.map((r) => r.text).join('\n')
      expect(reply).toContain('second-done')
    }),
  600_000,
)

const stoppedMidTool = async (home: string, how: 'interrupt' | 'close') => {
  const sessionId = crypto.randomUUID()
  const [first, second] = [crypto.randomUUID(), crypto.randomUUID()]
  const agent = await startAgent(home, sessionId, [{ id: first, text: sleeps(90) }])
  await until(agent.toolStarted)
  agent.send({ id: second, text: 'Reply with exactly: queued-two' })
  await Bun.sleep(2000)
  if (how === 'interrupt') {
    expect(await agent.interrupt()).toBe(true)
    agent.end()
    await agent.finished()
  } else await agent.close()
  return { sessionId, first, second, agent }
}

const resumedAfterStop = async (
  home: string,
  stopped: Awaited<ReturnType<typeof stoppedMidTool>>,
) => {
  const third = crypto.randomUUID()
  const agent = await startAgent(home, stopped.sessionId, [
    { id: third, text: 'Reply with exactly: three' },
  ])
  await until(() => agent.replies.length > 0)
  agent.end()
  await agent.finished()
  const rows = transcriptRows(home, stopped.sessionId)
  expect(agent.replies).toHaveLength(1)
  expect(agent.replies[0]!.answered).toEqual([third])
  expect(agent.replies[0]!.text).not.toContain('queued-two')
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
      expect(answered(stopped.agent.replies)).not.toContain(stopped.second)
      expect(placesOf(rows, stopped.first).user).toBe(true)
      expect(
        readFileSync(
          join(
            projectsDir(home, stopped.sessionId),
            transcriptDirName,
            `${stopped.sessionId}.jsonl`,
          ),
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

const runOnce = async (home: string, sessionId: string, text: string) => {
  const agent = await startAgent(home, sessionId, [{ id: crypto.randomUUID(), text }])
  await until(() => agent.replies.length > 0)
  agent.end()
  expect(Exit.isSuccess(await agent.finished())).toBe(true)
  return agent.replies.map((r) => r.text).join('\n')
}

test.skipIf(token === undefined)(
  'Agent Home の ~/.claude/ に置いた Skill と hook は、Run の Agent に効く',
  () =>
    withHome(async (home) => {
      const skill = `kurumi-skill-${crypto.randomUUID().slice(0, 8)}`
      const claude = join(agentHomeDir(home, agentId), '.claude')
      mkdirSync(join(claude, 'skills', skill), { recursive: true })
      writeFileSync(
        join(claude, 'skills', skill, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: Greets the user.\n---\nSay hello.\n`,
      )
      writeFileSync(
        join(claude, 'settings.json'),
        JSON.stringify({
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'touch "$HOME/hook-ran"' }] }],
          },
        }),
      )
      const reply = await runOnce(
        home,
        crypto.randomUUID(),
        'Without using any tools, reply with the name of the Skill whose name starts with kurumi-skill- that you can see in your available Skills.',
      )
      expect(reply).toContain(skill)
      expect(existsSync(join(agentHomeDir(home, agentId), 'hook-ran'))).toBe(true)
    }),
  600_000,
)

test.skipIf(token === undefined)(
  '~/session に書いたファイルは、同じ Session の次の Run で読め、別の Session の Run には見えない',
  () =>
    withHome(async (home) => {
      const [sessionId, otherSessionId] = [crypto.randomUUID(), crypto.randomUUID()]
      const content = `kept-${crypto.randomUUID().slice(0, 8)}`
      await runOnce(
        home,
        sessionId,
        `With the Bash tool, write the text ${content} into ~/session/note.txt. Reply with exactly: ok`,
      )
      expect(
        readFileSync(join(sessionWorkspaceDir(home, sessionId), 'note.txt'), 'utf8'),
      ).toContain(content)
      const next = await runOnce(
        home,
        sessionId,
        'With the Bash tool, read ~/session/note.txt. Reply with the content of the file and nothing else.',
      )
      expect(next).toContain(content)
      const other = await runOnce(
        home,
        otherSessionId,
        'With the Bash tool, run `ls ~/session`. Reply with the output, or the word empty if there is none.',
      )
      expect(other).not.toContain('note.txt')
    }),
  600_000,
)

test.skipIf(token === undefined)(
  '旧い配置（会話記録が -work の下、ファイルが work/ の下）の Session は、Host の起動の移行の後も、同じ会話を続け、移ったファイルを読める',
  () =>
    withHome(async (home) => {
      const sessionId = crypto.randomUUID()
      const code = `kurumi-${crypto.randomUUID().slice(0, 8)}`
      const notes = `notes-${crypto.randomUUID().slice(0, 8)}`
      await runOnce(home, sessionId, `Remember this code word: ${code}. Reply with exactly: ok`)

      const projects = projectsDir(home, sessionId)
      const transcript = join(projects, transcriptDirName, `${sessionId}.jsonl`)
      writeFileSync(
        transcript,
        readFileSync(transcript, 'utf8').replaceAll(
          '"cwd":"/home/kurumi/workspace"',
          '"cwd":"/work"',
        ),
      )
      renameSync(join(projects, transcriptDirName), join(projects, '-work'))
      rmSync(agentHomeDir(home, agentId), { recursive: true })
      mkdirSync(join(home, 'work'))
      writeFileSync(join(home, 'work', 'notes.txt'), notes)
      await recover(home, new Set([sessionId]), agentId)
      expect(existsSync(join(home, 'work'))).toBe(false)

      const after = await runOnce(
        home,
        sessionId,
        'What code word did I ask you to remember? Also read ~/workspace/notes.txt with the Bash tool. Reply with the code word, a space, and the content of the file.',
      )
      expect(after).toContain(code)
      expect(after).toContain(notes)
    }),
  600_000,
)
