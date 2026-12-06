import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunRuntime } from '@effect/platform-bun'
import { Config, Effect, Layer } from 'effect'

import { serverLayer } from './server.ts'

const options = Effect.gen(function* () {
  const port = yield* Config.Port('KURUMI_HOST_PORT').pipe(Config.withDefault(7420))
  const home = yield* Config.String('KURUMI_HOME').pipe(
    Config.withDefault(join(homedir(), '.kurumi-v2')),
  )
  const webOrigin = yield* Config.String('KURUMI_WEB_ORIGIN').pipe(
    Config.withDefault('http://localhost:5173'),
  )
  return { port, home, webOrigins: [webOrigin] }
})

Layer.launch(Layer.unwrap(Effect.map(options, serverLayer))).pipe(BunRuntime.runMain)
