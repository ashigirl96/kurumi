import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'

import { BunRuntime } from '@effect/platform-bun'
import { hostTokenPath, kurumiHome } from '@kurumi/host-api'
import { Config, Effect, Layer, Option } from 'effect'

import { serverLayer } from './server.ts'

const options = Effect.gen(function* () {
  const port = yield* Config.Port('KURUMI_HOST_PORT').pipe(Config.withDefault(7420))
  const home = kurumiHome(process.env, homedir())
  const webOrigin = yield* Config.String('KURUMI_WEB_ORIGIN').pipe(Config.option)
  const token = randomBytes(32).toString('hex')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(hostTokenPath(home), token, { mode: 0o600 })
  chmodSync(hostTokenPath(home), 0o600)
  const webOrigins = Option.match(webOrigin, {
    onNone: () => ['http://localhost:5173', 'http://127.0.0.1:5173'],
    onSome: (origin) => [origin],
  })
  return { port, home, webOrigins, token }
})

Layer.launch(Layer.unwrap(Effect.map(options, serverLayer))).pipe(BunRuntime.runMain)
