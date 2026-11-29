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

setInterval(() => {}, 2 ** 30)
void Effect.runPromise(program)
