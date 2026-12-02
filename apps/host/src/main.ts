import { parseArgs } from 'node:util'

import { dockerConnectorSandbox } from '@kurumi/agent-runtime/connector-sandbox'
import { startRelay, stopRelay } from '@kurumi/agent-runtime/relay'
import { dockerSandbox } from '@kurumi/agent-runtime/sandbox'
import { defaultApiBase } from '@kurumi/slack-channel/deliver'
import { Cause, Effect, Exit, Fiber } from 'effect'

import { bunKeychain } from './credentials/keychain.ts'
import { dockerNames } from './docker-names.ts'
import { exitOnFailure, failure } from './exit-codes.ts'
import { detectEntry, homePathOf } from './home.ts'
import { runHost } from './host.ts'
import { preflight } from './preflight.ts'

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

const program = runHost({
  entry: { origin, places, homePath },
  instance,
  keychain: bunKeychain,
  sandbox: ({ gatewayPort, ca, image, home, connectorImage }) =>
    Effect.gen(function* () {
      const names = dockerNames(home.id, instance)
      yield* preflight(image, connectorImage)
      const user = `${process.getuid!()}:${process.getgid!()}`
      const startThisRelay = startRelay({
        image,
        name: names.relay,
        port: relayPort,
        gatewayPort,
        label: names.relayLabel,
        user,
      })
      yield* Effect.acquireRelease(
        startThisRelay.pipe(Effect.mapError((e) => failure('relay', e.cause))),
        () => stopRelay(names.relay).pipe(Effect.ignore),
      )
      return {
        sandbox: dockerSandbox({
          image,
          relay: { name: names.relay, port: relayPort, start: startThisRelay },
          caBundlePath: ca.bundlePath,
          user,
          // 起動時の掃除は名札の付いたものを全部消すので、Instance ごとに名札を分ける。
          label: names.agentLabel,
        }),
        // 名札は Agent Sandbox と同じなので、今の掃除が Connector Sandbox も拾う。
        connectors: dockerConnectorSandbox({
          image: connectorImage,
          label: names.agentLabel,
          user,
        }),
      }
    }),
  slackApiBase,
  log: logLine,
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
