import { readFileSync } from 'node:fs'

import { Step } from '@kurumi/agent-runtime/testing/fake-cli'
import type { Script as ConnectorScript } from '@kurumi/agent-runtime/testing/fake-connector'
import { fakeConnectorSandbox } from '@kurumi/agent-runtime/testing/fake-connector-sandbox'
import { fakeSandbox } from '@kurumi/agent-runtime/testing/fake-sandbox'
import { Effect } from 'effect'
import { z } from 'zod'

import type { Keychain } from '../credentials/keychain.ts'
import { exitOnFailure } from '../exit-codes.ts'
import { runHost } from '../host.ts'

const [
  config = '',
  instance = '',
  keychainFile = '',
  slackApiBase = '',
  script = 'reply',
  extra = '{}',
] = process.argv.slice(2)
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
} = z
  .object({
    steps: z.array(z.array(Step)).optional(),
    upstreams: z.record(z.string(), z.string()).optional(),
    root: z.string().optional(),
    connectorScript: z.custom<ConnectorScript>().optional(),
    callTimeoutMs: z.number().optional(),
    connectorLimits: z.object({ readyMs: z.number(), computeMs: z.number() }).optional(),
    approvalTimeoutMs: z.number().optional(),
  })
  .parse(JSON.parse(extra))
const entries: Record<string, string> = JSON.parse(readFileSync(keychainFile, 'utf8'))
const never = () => Promise.reject(new Error('fixture keychains are read only'))
const keychain: Keychain = { get: async (id) => entries[id] ?? null, set: never, delete: never }

const program = runHost({
  entry: { origin, places, homePath },
  instance,
  keychain,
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
        { proxy: `127.0.0.1:${gatewayPort}`, caBundlePath: ca.bundlePath, ...(root && { root }) },
      ),
    }),
  ...(upstreams && { upstream: { upstreams } }),
  ...(callTimeoutMs !== undefined && { callTimeoutMs }),
  ...(connectorLimits && { connectorLimits }),
  ...(approvalTimeoutMs !== undefined && { approvalTimeoutMs }),
  slackApiBase,
  log: (entry) => console.log(JSON.stringify(entry)),
}).pipe(Effect.scoped, Effect.catchTags({ StartupFailure: exitOnFailure }))
void Effect.runPromise(program)
