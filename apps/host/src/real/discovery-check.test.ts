// 本物の Claude Code に、指示に書かれていない Action を発見させ、1 つのコードで複数回呼んで結果を加工させる。
// KURUMI_REAL_CHECKS=1 と CLAUDE_REAL_TOKEN のときだけ流れる。相手は偽の上流だけで、本物の GitHub には出ない。
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'

import { prepareConnectorCheck } from '@kurumi/agent-runtime/real/connector-isolation'
import { type RealStack, realAgent, startRealStack } from '@kurumi/agent-runtime/real/stack'
import {
  realChecksEnabled,
  realHarness,
  realLabel,
  until,
} from '@kurumi/agent-runtime/real/support'
import { Runtime } from '@kurumi/agent-runtime/runtime'
import {
  connectorImageTag,
  dockerConnectorSandbox,
} from '@kurumi/agent-runtime/sandbox/connector-sandbox'
import { makeConnectors } from '@kurumi/agent-runtime/sandbox/connectors'
import {
  allOutbound,
  allToolCalls,
  allTurns,
  inbound as fakeInbound,
  run,
} from '@kurumi/agent-runtime/testing/harness'
import { preview } from '@kurumi/credential-gateway/pipeline'
import { fakeUpstream } from '@kurumi/credential-gateway/testing'
import { Effect } from 'effect'

import { makeEntrance } from '../entrance.ts'

const stars: Record<string, number> = {
  alpha: 3,
  bravo: 5,
  charlie: 7,
  delta: 11,
  echo: 13,
  foxtrot: 17,
}
const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`
const relayName = 'kurumi-real-discovery-relay'

let stack: RealStack
let stopUpstream = () => {}
let upstream: ReturnType<typeof fakeUpstream>
const dataDirs: string[] = []

describe.skipIf(!realChecksEnabled)(
  '本物の Claude Code が Action を発見して、コードから呼ぶ',
  () => {
    beforeAll(async () => {
      upstream = fakeUpstream((seen) => {
        const repo = seen.path.split('/').at(-1) ?? ''
        return Response.json({ full_name: `o/${repo}`, stargazers_count: stars[repo] ?? 0 })
      })
      const connector = await prepareConnectorCheck(() => ({
        image: connectorImageTag(),
        label: realLabel,
        user,
      }))
      connector.upstream.stop()
      stopUpstream = upstream.stop
      const connection = connector.seed.connections[0]!
      const connectors = makeConnectors(
        dockerConnectorSandbox({ image: connectorImageTag(), label: realLabel, user }),
      )
      const own = (agent: string) => (agent === realAgent ? [connection] : [])
      stack = await startRealStack({
        agentLabel: realLabel,
        relayName,
        connector: {
          entrance: makeEntrance({
            connectors,
            assigned: async (agent, name) => own(agent).find((c) => c.name === name),
            verifyPin: () => {},
            assignedAll: async (agent) => own(agent),
            preview: (submission) => preview({ ports: stack.ports })(submission),
          }),
          upstreams: { 'api.github.com:443': upstream.origin },
          seed: connector.seed,
        },
      })
    }, 60_000)

    afterAll(async () => {
      stopUpstream()
      await stack.stop()
      for (const dir of dataDirs) rmSync(dir, { recursive: true, force: true })
    })

    test('指示に Action の名前が無くても、発見して 1 つのスクリプトで複数回呼び、結果を足し合わせる', async () => {
      const h = realHarness(stack)
      dataDirs.push(h.agentDir)
      const names = Object.keys(stars)
      await run(
        h,
        Effect.gen(function* () {
          const { receive } = yield* Runtime
          yield* receive(
            fakeInbound(
              `GitHub の接続を使って、リポジトリ ${names.map((n) => `o/${n}`).join('、')} の stargazers_count の合計を求めて。数が多いので、1 つのスクリプトにまとめて処理して。最後に合計の数だけを答えて。`,
              { agent: realAgent },
            ),
          )
          yield* until(
            'the turn',
            Effect.map(allTurns, (rows) => rows[0]?.state === 'completed'),
          )
          const tools = yield* allToolCalls
          const sum = Object.values(stars).reduce((a, b) => a + b, 0)
          const finals = (yield* allOutbound).filter((r) => r.kind === 'final')
          expect(JSON.stringify(finals)).toContain(String(sum))
          console.error(
            `[tool_calls] ${JSON.stringify(tools.map((t) => [t.toolName, t.inputSummary.slice(0, 400)]))}`,
          )
          const sent = stack.ports.seen.filter((r) => r.entry.route === 'connector')
          console.error(
            `[gateway] ${JSON.stringify(sent.map((r) => [r.entry.path, r.entry.labels, r.result?.outcome, r.result?.status]))}`,
          )
          // モデルが試しに 1 回だけ呼ぶことがあるので、集合で比べる
          const expected = new Set(names.map((n) => `/repos/o/${n}`))
          expect(new Set(sent.map((r) => r.entry.path))).toEqual(expected)
          expect(new Set(sent.map((r) => r.entry.labels?.action))).toEqual(
            new Set(['github.repository.get']),
          )
          // Action の呼び出し（記録の行）が、モデルが使った道具の回数より多い。1 回ごとにモデルを介していない
          expect(sent.length).toBeGreaterThan(tools.filter((t) => t.toolName === 'Bash').length)
          expect(new Set(upstream.requests.map((r) => r.path))).toEqual(expected)
        }),
      )
    }, 300_000)
  },
)
