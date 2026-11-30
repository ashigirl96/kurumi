import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { startRelay, stopRelay } from '@kurumi/agent-runtime/relay'
import { Runtime } from '@kurumi/agent-runtime/runtime'
import { dockerSandbox } from '@kurumi/agent-runtime/sandbox'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import { defaultApiBase, makeSlackDeliver } from '@kurumi/slack-channel/deliver'
import { connectSocketMode } from '@kurumi/slack-channel/socket-mode'
import { Cause, Effect, Exit, Fiber } from 'effect'

import { bunKeychain } from './credentials/keychain.ts'
import { dbLayer } from './db.ts'
import { dockerNames } from './docker-names.ts'
import { exitOnFailure, failure } from './exit-codes.ts'
import { detectEntry, homePathOf } from './home.ts'
import { agentDir, instanceDbPath } from './paths.ts'
import { preflight } from './preflight.ts'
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
    credentials: new Map([
      [settings.agent, { model: values.modelToken, github: values.githubPat }],
    ]),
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

  const runtimeLayer = Runtime.layer({
    agents: {
      [settings.agent]: {
        dir: agentDir(home.path, instance, settings.agent),
        instructions: settings.instructions,
        model: settings.model,
        git: settings.git,
      },
    },
    sandbox: dockerSandbox({
      image,
      relay: { name: names.relay, port: relayPort, start: startThisRelay },
      caBundlePath: ca.bundlePath,
      user,
      // 起動時の掃除は名札の付いたものを全部消すので、Instance ごとに名札を分ける。
      label: names.agentLabel,
    }),
    channels: {
      slack: makeSlackDeliver({ botToken: values.slack.botToken, apiBase: slackApiBase }),
    },
    onApprovalRequest: () => Effect.void,
    credentialGateway: gateway,
  })
  yield* Effect.gen(function* () {
    const runtime = yield* Runtime
    yield* connectSocketMode({
      appToken: values.slack.appToken,
      apiBase: slackApiBase,
      userId: settings.slackUserId,
      agent: settings.agent,
      receive: runtime.receive,
      log: logLine,
    })
    yield* Effect.never
  }).pipe(
    Effect.provide(runtimeLayer),
    Effect.provide(dbLayer(instanceDbPath(home.path, instance), 'check')),
  )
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
