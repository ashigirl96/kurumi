import { Effect } from 'effect'

import { dbLayer } from '../db.ts'
import { exitCodes } from '../exit-codes.ts'

const program = Effect.gen(function* () {
  console.log('opened')
  yield* Effect.never
}).pipe(
  Effect.provide(dbLayer(process.argv[2]!)),
  Effect.catchTag('DatabaseLocked', () => Effect.sync(() => process.exit(exitCodes.lock))),
)

// 回収で接続が閉じても lock が残ることを確かめるため、短い間隔で回収をかけ続ける。
setInterval(() => Bun.gc(true), 50)
void Effect.runPromise(program)
