import { Effect, Layer } from 'effect'

import { storeLayer } from '../connection-store.ts'
import { dbLayer } from '../db.ts'
import { exitOnFailure, failure } from '../exit-codes.ts'
import { instanceDbPath } from '../paths.ts'
import { checkAgentConnections, lockSlackApps, startupHead } from '../startup.ts'

// 起動の前半を本物のまま呼ぶ。
const [config = '', instance = ''] = process.argv.slice(2)
const { origin, places, homePath } = JSON.parse(config)

// 回収で fd が閉じてもロックが残ることを確かめるため、短い間隔で回収をかけ続ける。
setInterval(() => Bun.gc(true), 50)

const program = Effect.gen(function* () {
  const { home, image, settings } = yield* startupHead({
    origin,
    places,
    homePath,
    instance,
  })
  const databases = yield* Layer.build(dbLayer(instanceDbPath(home.path, instance), 'check')).pipe(
    Effect.mapError((e) => failure('config', e)),
  )
  const store = yield* Layer.build(storeLayer(home, places, 'open')).pipe(
    Effect.mapError((e) => failure('credential', e)),
  )
  yield* Effect.gen(function* () {
    yield* checkAgentConnections(home.path, instance, settings)
    yield* lockSlackApps(places, settings)
    console.log(`ready ${image}`)
    yield* Effect.never
  }).pipe(Effect.provideContext(databases), Effect.provideContext(store))
}).pipe(Effect.scoped, Effect.catchTags({ StartupFailure: exitOnFailure }))
void Effect.runPromise(program)
