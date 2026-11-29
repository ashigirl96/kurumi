// 本物の確認用のホスト。別のプロセスでゲートウェイ、中継、Runtime を動かし、関所の中で自分を SIGKILL する。
// 使い方: CLAUDE_REAL_TOKEN=… bun kill-host.ts <dataDir>
import { join } from 'node:path'

import { Effect, Layer } from 'effect'

import { Runtime } from '../runtime.ts'
import { dockerSandbox } from '../sandbox.ts'
import { testDbLayer } from '../testing/db.ts'
import { startRealStack } from './stack.ts'
import { killRelayName, realLabel } from './support.ts'

const dataDir = process.argv[2]
if (dataDir === undefined) throw new Error('usage: bun kill-host.ts <dataDir>')

const stack = await startRealStack({
  agentLabel: realLabel,
  relayName: killRelayName,
  pkiDir: join(dataDir, 'pki'),
})

const runtime = Runtime.layer({
  dataDir,
  agent: 'real-checks',
  sandbox: dockerSandbox(stack.dockerConfig),
  channels: { chat: () => Effect.void },
  credentialGateway: stack.gateway,
  onApprovalRequest: () => Effect.void,
  model: 'haiku',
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
      conversation: 'c1',
      platformMessageId: 'm1',
      sender: 'user',
      body: 'Run exactly one Bash command: `echo ran > /work/sideeffect.txt`. Then reply DONE.',
      receivedAt: new Date(),
    })
    return yield* Effect.never
  }).pipe(Effect.provide(runtime)),
)
