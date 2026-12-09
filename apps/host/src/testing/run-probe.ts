import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect, Logger } from 'effect'

import { dockerSandboxLayer } from '../agent-sandbox/docker.ts'
import { openKurumiDb } from '../db.ts'
import { makeSessionRuns } from '../execution/session-runs.ts'
import { recover, removeTree } from '../home.ts'
import { type Access, makeRunTags } from '../internal-api.ts'

export type Ending = 'finish' | 'interrupt'

const waitFor = (done: () => Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !(yield* done()); i++) yield* Effect.promise(() => Bun.sleep(50))
  })

/** Linux の Bun は、起動した後に変えた PATH を `Bun.spawn` に使わないので、偽の `docker` を PATH に置いた子のプロセスで動かす */
const main = async () => {
  const access: Access = process.env['PROBE_ACCESS'] === 'read' ? 'read' : 'all'
  const ending: Ending = process.env['PROBE_ENDING'] === 'interrupt' ? 'interrupt' : 'finish'
  const bin = process.env['PROBE_DIR']!
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'kurumi-run-')))
  try {
    await recover(home, new Set())
    const [tags, issued] = [makeRunTags(), [] as string[]]
    const db = openKurumiDb(home)
    try {
      const program = Effect.gen(function* () {
        const runs = yield* makeSessionRuns({
          home,
          db,
          settings: Effect.succeed({ credentials: new Map(), deniedHosts: new Set() }),
          syncCodemode: Effect.void,
          internalUrl: Effect.succeed('http://127.0.0.1:1'),
          runTags: {
            ...tags,
            issue: (a) => {
              const tag = tags.issue(a)
              issued.push(tag)
              return tag
            },
          },
        })
        let runId: string
        if (access === 'read') {
          const ids = {
            occurrenceId: crypto.randomUUID(),
            sessionId: crypto.randomUUID(),
            runId: crypto.randomUUID(),
          }
          const now = Date.now()
          db.acceptMessage({
            sessionId: ids.sessionId,
            newSession: true,
            id: crypto.randomUUID(),
            text: 'hello',
            now,
          })
          db.beginRun({ runId: ids.runId, sessionId: ids.sessionId, sent: [], now })
          runId = runs.startOccurrenceRun(ids, 'hello')
        } else {
          yield* runs.operations.sendMessage({ text: 'hello' })
          runId = (yield* runs.operations.listRuns)[0]!.id
        }
        yield* waitFor(() => Effect.succeed(existsSync(join(bin, 'hold.reached'))))
        const during = tags.accessOf(issued[0])
        if (ending === 'interrupt') yield* runs.operations.cancelRun(runId)
        else writeFileSync(join(bin, 'hold.go'), '')
        yield* waitFor(() => Effect.map(runs.sandboxes, (s) => s.runningRuns === 0))
        const status = db.run(runId)?.status._tag
        console.log(during ?? '-', tags.accessOf(issued[0]) ?? '-', status === 'succeeded')
      }).pipe(
        Effect.scoped,
        Effect.provide(dockerSandboxLayer(home)),
        Effect.provide(Logger.layer([])),
      )
      await Effect.runPromise(program)
    } finally {
      db.close()
    }
  } finally {
    await removeTree(home)
  }
}

if (import.meta.main) await main()
