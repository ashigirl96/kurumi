import { readFileSync } from 'node:fs'

import { Effect, Layer } from 'effect'

import { storeLayer } from '../connection-store.ts'
import type { Keychain } from '../credentials/keychain.ts'
import { dbLayer } from '../db.ts'
import { exitOnFailure, failure } from '../exit-codes.ts'
import { instanceDbPath } from '../paths.ts'
import { checkAgentConnections, startupHead } from '../startup.ts'

// 起動の前半を本物のまま呼び、鍵束だけをファイルから作ったメモリ上のものに替える。
const [config = '', instance = '', keychainFile = '', timeoutMs = '', mode] = process.argv.slice(2)
const { origin, places, homePath } = JSON.parse(config)
const entries: Record<string, string> = JSON.parse(readFileSync(keychainFile, 'utf8'))
const never = () => Promise.reject(new Error('fixture keychains are read only'))
const keychain: Keychain = {
  get: mode === 'hang' ? () => new Promise(() => {}) : async (id) => entries[id] ?? null,
  set: never,
  delete: never,
}

// 回収で fd が閉じてもロックが残ることを確かめるため、短い間隔で回収をかけ続ける。
setInterval(() => Bun.gc(true), 50)

const program = Effect.gen(function* () {
  const { home, image, settings } = yield* startupHead({
    origin,
    places,
    homePath,
    instance,
    keychain,
    keychainTimeoutMs: Number(timeoutMs),
  })
  const databases = yield* Layer.build(dbLayer(instanceDbPath(home.path, instance), 'check')).pipe(
    Effect.mapError((e) => failure('config', e)),
  )
  const store = yield* Layer.build(storeLayer(home, places, 'open')).pipe(
    Effect.mapError((e) => failure('credential', e)),
  )
  yield* Effect.gen(function* () {
    yield* checkAgentConnections(home.path, instance, settings)
    console.log(`ready ${image}`)
    yield* Effect.never
  }).pipe(Effect.provideContext(databases), Effect.provideContext(store))
}).pipe(Effect.scoped, Effect.catchTags({ StartupFailure: exitOnFailure }))
void Effect.runPromise(program)
