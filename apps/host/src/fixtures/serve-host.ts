import { Step } from '@kurumi/agent-runtime/testing/fake-cli'
import { fakeSandbox } from '@kurumi/agent-runtime/testing/fake-sandbox'
import { Effect } from 'effect'
import { z } from 'zod'

import { exitOnFailure } from '../exit-codes.ts'
import { runHost } from '../host.ts'

const [config = '', instance = '', slackApiBase = '', script = 'reply', extra = '{}'] =
  process.argv.slice(2)
const { origin, places, homePath } = JSON.parse(config)
// steps は n 回目に起こした Agent の段取り。足りない分は最後のものを使う。upstreams は偽の上流、root は合図の置き場。
const { steps, upstreams, root } = z
  .object({
    steps: z.array(z.array(Step)).optional(),
    upstreams: z.record(z.string(), z.string()).optional(),
    root: z.string().optional(),
  })
  .parse(JSON.parse(extra))

const program = runHost({
  entry: { origin, places, homePath },
  instance,
  sandbox: ({ gatewayPort, ca }) =>
    Effect.succeed(
      fakeSandbox(
        (n) => ({
          first: {
            steps: steps?.[Math.min(n, steps.length - 1)] ?? [
              ...(script === 'parked' ? [{ kind: 'park', name: 'hold' } as const] : []),
              { kind: 'say', text: '返事' },
            ],
          },
        }),
        { proxy: `127.0.0.1:${gatewayPort}`, caBundlePath: ca.bundlePath, ...(root && { root }) },
      ),
    ),
  ...(upstreams && { upstream: { upstreams } }),
  slackApiBase,
  log: (entry) => console.log(JSON.stringify(entry)),
}).pipe(Effect.scoped, Effect.catchTags({ StartupFailure: exitOnFailure }))
void Effect.runPromise(program)
