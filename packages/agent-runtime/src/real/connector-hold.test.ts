// 本物の Connector Sandbox（`codemode.ts`）が、Host が要求を長く持つ間（承認待ち）も呼び出しを打ち切らないこと。
// KURUMI_REAL_CHECKS=1 のときだけ流れる。Docker と Connector のイメージだけを使い、上流には出ない。
import { describe, expect, test } from 'bun:test'

import type { ConnectorRef } from '@kurumi/connections/model'
import { Effect, Exit, Scope } from 'effect'

import { connectorImageTag, dockerConnectorSandbox } from '../sandbox/connector-sandbox.ts'
import { type HostReply, makeConnectors } from '../sandbox/connectors.ts'
import { realChecksEnabled, realLabel } from './support.ts'

const github: ConnectorRef = { name: 'github', origin: 'shipped' }
const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`
// Codemode の既定の打ち切り（60 秒）を確かに越える長さ
const heldMs = 70_000

describe.skipIf(!realChecksEnabled)('本物の Connector Sandbox が要求の答えを待つ', () => {
  test('Host が要求を 1 分を越えて持っても、呼び出しは打ち切られずに結果を返す', async () => {
    const connectors = makeConnectors(
      dockerConnectorSandbox({ image: connectorImageTag(), label: realLabel, user }),
    )
    const scope = Scope.makeUnsafe()
    const started = Date.now()
    try {
      const outcome = await connectors.call(
        { owner: 'turn:1', connectionId: 'c-hold', connector: github },
        scope,
        { id: 'hold-1', action: 'github.repository.get', input: { owner: 'o', repo: 'r' } },
        async (): Promise<HostReply> => {
          await Bun.sleep(heldMs)
          return {
            kind: 'response',
            status: 200,
            headers: [['content-type', 'application/json']],
            body64: Buffer.from(JSON.stringify({ full_name: 'o/r' })).toString('base64'),
          }
        },
      )
      console.error(
        `[connector-hold] ${JSON.stringify({ seconds: (Date.now() - started) / 1000, outcome })}`,
      )
      expect(outcome).toMatchObject({ kind: 'done', ok: true })
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  }, 150_000)
})
