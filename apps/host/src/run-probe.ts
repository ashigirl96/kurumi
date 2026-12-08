import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeInbox, userMessage } from '@kurumi/agent/agent'
import { Effect, Exit, Fiber } from 'effect'

import { type Access, makeRunTags } from './internal-api.ts'
import { executeRun } from './run.ts'
import { newId, projectsDir, recover, removeTree } from './sessions.ts'

/** `finish` は入力を終えて Run を成功で終わらせ、`interrupt` は Run の fiber を中断する */
export type Ending = 'finish' | 'interrupt'

/**
 * `executeRun` を 1 回動かし、Agent の入力を `hold` で止めている間と、Run が終わった後の、名札の権限と、Run が成功したかを、空白で区切って 1 行で出力する（権限は、名札が無ければ `-`）。
 * Linux の Bun は、起動した後に変えた PATH を `Bun.spawn` に使わないので、偽の `docker` を PATH に置いた子のプロセスで動かす
 */
const main = async () => {
  const access: Access = process.env['PROBE_ACCESS'] === 'read' ? 'read' : 'all'
  const ending: Ending = process.env['PROBE_ENDING'] === 'interrupt' ? 'interrupt' : 'finish'
  const bin = process.env['PROBE_DIR']!
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-run-')))
  try {
    await recover(home, new Set())
    const [tags, issued] = [makeRunTags(), [] as string[]]
    const sessionId = crypto.randomUUID()
    const inbox = makeInbox()
    inbox.push(userMessage(crypto.randomUUID(), 'hello'))
    const fiber = Effect.runFork(
      executeRun({
        home,
        id: newId(),
        sessionId,
        inbox,
        projectsDir: projectsDir(home, sessionId),
        start: { sessionId },
        credentials: new Map(),
        deniedHosts: new Set(),
        internalApi: {
          url: 'http://127.0.0.1:1',
          access,
          tags: {
            ...tags,
            issue: (a) => {
              const tag = tags.issue(a)
              issued.push(tag)
              return tag
            },
          },
        },
        onEvent: () => {},
        onToolCalls: () => {},
        onUuid: () => {},
        onResult: () => {},
        onSpawn: () => {},
        onAgentEnd: () => {},
        onSandboxGone: () => {},
        onInterrupt: () => {},
      }),
    )
    for (let i = 0; i < 200 && !existsSync(join(bin, 'hold.reached')); i++) await Bun.sleep(50)
    const during = tags.accessOf(issued[0])
    if (ending === 'interrupt') await Effect.runPromise(Fiber.interrupt(fiber))
    else {
      writeFileSync(join(bin, 'hold.go'), '')
      inbox.end()
    }
    const exit = await Effect.runPromise(Fiber.await(fiber))
    console.log(during ?? '-', tags.accessOf(issued[0]) ?? '-', Exit.isSuccess(exit))
  } finally {
    await removeTree(home)
  }
}

if (import.meta.main) await main()
