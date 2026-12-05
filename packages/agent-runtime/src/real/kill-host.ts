import { join } from 'node:path'

import { Effect, Layer } from 'effect'

import { Runtime } from '../runtime.ts'
import { dockerSandbox } from '../sandbox/agent-sandbox.ts'
import { testDbLayer } from '../testing/db.ts'
import { realAgent, realGit, startRealStack } from './stack.ts'
import { killLabel, killRelayName } from './support.ts'

const dataDir = process.argv[2]
if (dataDir === undefined) throw new Error('usage: bun kill-host.ts <dataDir>')

const stack = await startRealStack({
  agentLabel: killLabel,
  relayName: killRelayName,
  pkiDir: join(dataDir, 'pki'),
})

const runtime = Runtime.layer({
  agents: {
    [realAgent]: {
      dir: dataDir,
      model: 'haiku',
      git: realGit,
      channels: { chat: { deliver: () => Effect.succeed([]) } },
    },
  },
  sandbox: dockerSandbox(stack.dockerConfig),
  credentialGateway: stack.gateway,
  policy: ({ toolName }) => {
    if (toolName === 'Bash') process.kill(process.pid, 'SIGKILL')
    return 'allow'
  },
}).pipe(Layer.provideMerge(testDbLayer))

await Effect.runPromise(
  Effect.gen(function* () {
    const { receive } = yield* Runtime
    yield* receive({
      channel: 'chat',
      room: 'c1',
      agent: realAgent,
      platformMessageId: 'm1',
      sender: 'user',
      senderName: 'user',
      fromUser: true,
      conversationKind: 'dm',
      conversationName: 'user',
      mentioned: false,
      body: 'Run exactly one Bash command: `echo ran > /work/sideeffect.txt`. Then reply DONE.',
      receivedAt: new Date(),
    })
    return yield* Effect.never
  }).pipe(Effect.provide(runtime)),
)
