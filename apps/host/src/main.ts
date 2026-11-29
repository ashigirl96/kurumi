import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { startRelay, stopRelay } from '@kurumi/agent-runtime/relay'
import { Runtime } from '@kurumi/agent-runtime/runtime'
import { agentImage, dockerSandbox } from '@kurumi/agent-runtime/sandbox'
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { startCredentialGateway } from '@kurumi/credential-gateway/gateway'
import { makeSlackDeliver } from '@kurumi/slack-channel/deliver'
import { connectSocketMode } from '@kurumi/slack-channel/socket-mode'
import { Cause, Effect, Exit, Fiber } from 'effect'

import { kurumiHome, kurumiPaths, loadConfig } from './config.ts'
import { dbLayer } from './db.ts'
import { exitCodes, failure } from './exit-codes.ts'
import { tryLock } from './lock.ts'
import { preflight } from './preflight.ts'
import { readSecrets, readServiceAccountToken } from './secrets.ts'

const home = kurumiHome()
mkdirSync(home, { recursive: true })

// fd は閉じずに持ち続ける。プロセスが終わればカーネルが手放す。
if (tryLock(join(home, 'host.lock')) === undefined) {
  console.error('another Kurumi host holds host.lock')
  process.exit(exitCodes.lock)
}

// 起動時の掃除は名札の付いたものを全部消すので、置き場所ごとに名札と中継を分けて、ほかの Kurumi のターンを巻き込まない。
const instance = createHash('sha256').update(home).digest('hex').slice(0, 12)
const relayName = `kurumi-relay-${instance}`
const agentLabel = `kurumi.agent=${instance}`
const relayPort = 3128

const logLine = (entry: object) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }))

const exit = (code: number) => Effect.sync(() => process.exit(code))

const program = Effect.gen(function* () {
  const config = yield* loadConfig(home)
  const token = yield* readServiceAccountToken
  const secrets = yield* readSecrets(token, config.secrets)
  yield* preflight(config)
  yield* Effect.sync(() => {
    mkdirSync(config.paths.data, { recursive: true })
    mkdirSync(config.paths.logs, { recursive: true })
  })

  const ca = yield* ensureCa(config.paths.ca).pipe(Effect.mapError((e) => failure('ca', e.cause)))
  // 別のプロセスに置くと、ホストが死んだ後も古いトークンを通す。
  const gateway = yield* startCredentialGateway({
    port: 0,
    ca,
    credentials: { anthropic: secrets.modelToken, github: secrets.githubPat },
    log: logLine,
  })
  const user = `${process.getuid!()}:${process.getgid!()}`
  const startThisRelay = startRelay({
    image: agentImage,
    name: relayName,
    port: relayPort,
    gatewayPort: gateway.port,
    label: `kurumi.relay=${instance}`,
    user,
  })
  yield* Effect.acquireRelease(
    startThisRelay.pipe(Effect.mapError((e) => failure('relay', e.cause))),
    () => stopRelay(relayName).pipe(Effect.ignore),
  )

  const runtimeLayer = Runtime.layer({
    agentDir: join(config.paths.data, 'agents', config.agent.name),
    agent: config.agent.name,
    instructions: config.instructions,
    model: config.model,
    sandbox: dockerSandbox({
      image: agentImage,
      relay: { name: relayName, port: relayPort, start: startThisRelay },
      caBundlePath: ca.bundlePath,
      git: config.git,
      user,
      label: agentLabel,
    }),
    channels: { slack: makeSlackDeliver({ botToken: secrets.slackBotToken }) },
    onApprovalRequest: () => Effect.void,
    credentialGateway: gateway,
  })
  yield* Effect.gen(function* () {
    const runtime = yield* Runtime
    yield* connectSocketMode({
      appToken: secrets.slackAppToken,
      userId: config.slackUserId,
      receive: runtime.receive,
      log: logLine,
    })
    yield* Effect.never
  }).pipe(Effect.provide(runtimeLayer))
}).pipe(Effect.scoped)

// Effect.never は event loop を握らないので、timer で process を生かす。
setInterval(() => {}, 2 ** 30)
const main = Effect.runFork(
  program.pipe(
    Effect.provide(dbLayer(kurumiPaths(home).db)),
    Effect.catchTags({
      StartupFailure: (e) =>
        Effect.sync(() => console.error(e.message)).pipe(Effect.andThen(exit(exitCodes[e.check]))),
    }),
  ),
)
main.addObserver((result) => {
  const stopped = Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)
  if (Exit.isFailure(result) && !stopped) console.error(Cause.pretty(result.cause))
  process.exit(stopped ? 0 : 1)
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => void Effect.runFork(Fiber.interrupt(main)))
}
