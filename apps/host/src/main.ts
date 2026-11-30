import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { startRelay, stopRelay } from '@kurumi/agent-runtime/relay'
import { dockerSandbox } from '@kurumi/agent-runtime/sandbox'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import { defaultApiBase } from '@kurumi/slack-channel/deliver'
import { Cause, Effect, Exit, Fiber } from 'effect'

import { bunKeychain } from './credentials/keychain.ts'
import { dockerNames } from './docker-names.ts'
import { exitOnFailure, failure } from './exit-codes.ts'
import { detectEntry, homePathOf } from './home.ts'
import { preflight } from './preflight.ts'
import { serve } from './serve.ts'
import { startupHead } from './startup.ts'

const { instance } = parseArgs({ options: { instance: { type: 'string' } } }).values
if (instance === undefined) {
  console.error('usage: bun apps/host/src/main.ts --instance <name>')
  process.exit(2)
}

const { origin, places, homeOverride } = detectEntry()
const homePath = homePathOf(origin, places, homeOverride)
const relayPort = 3128
const slackApiBase = process.env.KURUMI_SLACK_API_BASE ?? defaultApiBase

const logLine = (entry: object) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }))

const program = Effect.gen(function* () {
  const { settings, values, dir, home, image } = yield* startupHead({
    origin,
    places,
    homePath,
    instance,
    keychain: bunKeychain,
  })
  const names = dockerNames(home.id, instance)
  const caDir = join(dir, 'ca')
  yield* preflight(caDir, image)

  const ca = yield* ensureCa(caDir).pipe(Effect.mapError((e) => failure('ca', e.cause)))
  // 別のプロセスに置くと、ホストが死んだ後も古いトークンを通す。
  const gateway = yield* startCredentialGateway({
    port: 0,
    ca,
    credentials: new Map(
      Object.entries(values).map(([agent, v]) => [
        agent,
        { model: v.modelToken, github: v.githubPat },
      ]),
    ),
    log: logLine,
  })
  const user = `${process.getuid!()}:${process.getgid!()}`
  const startThisRelay = startRelay({
    image,
    name: names.relay,
    port: relayPort,
    gatewayPort: gateway.port,
    label: names.relayLabel,
    user,
  })
  yield* Effect.acquireRelease(
    startThisRelay.pipe(Effect.mapError((e) => failure('relay', e.cause))),
    () => stopRelay(names.relay).pipe(Effect.ignore),
  )

  yield* serve({
    home: home.path,
    instance,
    settings,
    values,
    sandbox: dockerSandbox({
      image,
      relay: { name: names.relay, port: relayPort, start: startThisRelay },
      caBundlePath: ca.bundlePath,
      user,
      // 起動時の掃除は名札の付いたものを全部消すので、Instance ごとに名札を分ける。
      label: names.agentLabel,
    }),
    credentialGateway: gateway,
    slackApiBase,
    log: logLine,
  })
}).pipe(Effect.scoped)

// Effect.never は event loop を握らないので、timer で process を生かす。
setInterval(() => {}, 2 ** 30)
const main = Effect.runFork(program.pipe(Effect.catchTags({ StartupFailure: exitOnFailure })))
main.addObserver((result) => {
  const stopped = Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)
  if (Exit.isFailure(result) && !stopped) console.error(Cause.pretty(result.cause))
  process.exit(stopped ? 0 : 1)
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => void Effect.runFork(Fiber.interrupt(main)))
}
