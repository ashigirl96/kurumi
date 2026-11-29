import { join } from 'node:path'

import { Effect } from 'effect'

import { dbLayer } from '../db.ts'
import { exitCodes } from '../exit-codes.ts'
import { tryLock } from '../lock.ts'

const home = process.argv[2]!
if (tryLock(join(home, 'host.lock')) === undefined) process.exit(exitCodes.lock)

// 回収で fd が閉じてもロックが残ることを確かめるため、短い間隔で回収をかけ続ける。
setInterval(() => Bun.gc(true), 50)

const program = Effect.gen(function* () {
  console.log('held')
  yield* Effect.never
}).pipe(Effect.provide(dbLayer(join(home, 'kurumi.db'))))
void Effect.runPromise(program)
