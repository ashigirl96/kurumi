import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { Step } from '@kurumi/agent-runtime/testing/fake-cli'
import type { Script as ConnectorScript } from '@kurumi/agent-runtime/testing/fake-connector'
import { fakeConnectorSandbox } from '@kurumi/agent-runtime/testing/fake-connector-sandbox'
import { fakeSandbox } from '@kurumi/agent-runtime/testing/fake-sandbox'
import { Duration, Effect } from 'effect'
import { z } from 'zod'

import { exitOnFailure } from '../exit-codes.ts'
import { runHost } from '../host.ts'

const [config = '', slackApiBase = '', script = 'reply', extra = '{}'] = process.argv.slice(2)
const { origin, places, homePath } = JSON.parse(config)
// steps は n 回目に起こした Agent の段取り。足りない分は最後のものを使う。upstreams は偽の上流、root は合図の置き場。
// connectorScript は偽の Connector の台本、callTimeoutMs と connectorLimits は上流と Connector を待つ上限、approvalTimeoutMs は承認を待つ上限。
const {
  steps,
  upstreams,
  root,
  connectorScript,
  callTimeoutMs,
  connectorLimits,
  approvalTimeoutMs,
  heartbeatMs,
  schedule,
} = z
  .object({
    steps: z.array(z.array(Step)).optional(),
    upstreams: z.record(z.string(), z.string()).optional(),
    root: z.string().optional(),
    connectorScript: z.custom<ConnectorScript>().optional(),
    callTimeoutMs: z.number().optional(),
    connectorLimits: z.object({ readyMs: z.number(), computeMs: z.number() }).optional(),
    approvalTimeoutMs: z.number().optional(),
    heartbeatMs: z.number().optional(),
    // 予定の見回りの時計。clockFile の中の ms を now として読むので、試験が別のプロセスから時計を進められる
    schedule: z.object({ clockFile: z.string(), intervalMs: z.number() }).optional(),
  })
  .parse(JSON.parse(extra))

const program = runHost({
  entry: { origin, places, homePath },
  sandbox: ({ gatewayPort, ca }) =>
    Effect.succeed({
      connectors: fakeConnectorSandbox(() => connectorScript ?? { actions: {} }),
      sandbox: fakeSandbox(
        (n) => ({
          first: {
            steps: steps?.[Math.min(n, steps.length - 1)] ?? [
              ...(script === 'parked' ? [{ kind: 'park', name: 'hold' } as const] : []),
              { kind: 'say', text: '返事' },
            ],
          },
        }),
        {
          proxy: `127.0.0.1:${gatewayPort}`,
          caBundlePath: ca.bundlePath,
          // 試験はこのプロセスを kill するので、合図の置き場は試験の片付けが消す Kurumi Home の隣に置く。
          root: root ?? join(dirname(homePath), `fake-sandbox-${crypto.randomUUID()}`),
        },
      ),
    }),
  ...(upstreams && { upstream: { upstreams } }),
  ...(callTimeoutMs !== undefined && { callTimeoutMs }),
  ...(connectorLimits && { connectorLimits }),
  ...(approvalTimeoutMs !== undefined && { approvalTimeoutMs }),
  ...(heartbeatMs !== undefined && { heartbeatMs }),
  ...(schedule && {
    schedule: {
      now: () => Number(readFileSync(schedule.clockFile, 'utf8')),
      interval: Duration.millis(schedule.intervalMs),
    },
  }),
  slackApiBase,
  log: (entry) => console.log(JSON.stringify(entry)),
}).pipe(Effect.scoped, Effect.catchTags({ StartupFailure: exitOnFailure }))
void Effect.runPromise(program)
