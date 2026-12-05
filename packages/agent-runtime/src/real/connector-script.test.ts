// 本物の Connector Sandbox（`codemode.ts`）が、Wake Check の本文を Code Mode の本文として流すこと。
// KURUMI_REAL_CHECKS=1 のときだけ流れる。Docker と Connector のイメージだけを使い、上流には出ない。
import { describe, expect, test } from 'bun:test'

import type { ConnectorRef } from '@kurumi/connections/model'
import { Effect, Exit, Scope } from 'effect'

import { connectorImageTag, dockerConnectorSandbox } from '../sandbox/connector-sandbox.ts'
import { type CallOutcome, type HostReply, makeConnectors } from '../sandbox/connectors.ts'
import { realChecksEnabled, realLabel } from './support.ts'

const github: ConnectorRef = { name: 'github', origin: 'shipped' }
const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`
const reply: HostReply = {
  kind: 'response',
  status: 200,
  headers: [['content-type', 'application/json']],
  body64: Buffer.from(JSON.stringify({ full_name: 'o/r' })).toString('base64'),
}

const runScript = async (script: string, answerMs = 0) => {
  const connectors = makeConnectors(
    dockerConnectorSandbox({ image: connectorImageTag(), label: realLabel, user }),
  )
  const scope = Scope.makeUnsafe()
  const requests: unknown[] = []
  try {
    const outcome: CallOutcome = await connectors.call(
      { owner: 'check:1', connectionId: 'c-script', connector: github },
      scope,
      { id: 'script-1', script, input: { since: '2026-12-04T00:00:00.000Z' } },
      async (raw): Promise<HostReply> => {
        requests.push(raw)
        await Bun.sleep(answerMs)
        return reply
      },
    )
    return { outcome, requests }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
}

describe.skipIf(!realChecksEnabled)('本物の Connector Sandbox が Wake Check の本文を流す', () => {
  test('input を読み、Action を呼び、返した値がそのまま返る', async () => {
    const { outcome, requests } = await runScript(
      "const r = await github.repository.get({ owner: 'o', repo: 'r' }); return { wake: true, note: input.since + ' ' + JSON.stringify(r).length }",
    )
    console.error(`[connector-script] ${JSON.stringify({ outcome, requests })}`)
    expect(outcome).toMatchObject({ kind: 'done', ok: true, value: { wake: true } })
    expect(requests).toHaveLength(1)
  }, 60_000)

  test('return を書き忘れた本文は、エラーにならず値が無い（null）', async () => {
    const { outcome } = await runScript('const a = 1')
    expect(outcome).toMatchObject({ kind: 'done', ok: true, value: null })
  }, 60_000)

  test('投げた本文は、1 行目だけが done の失敗になる', async () => {
    const { outcome } = await runScript("throw new Error('boom\\nsecond')")
    expect(outcome).toEqual({ kind: 'done', ok: false, error: expect.stringContaining('boom') })
  }, 60_000)

  test('Action を並べて呼ぶ本文は、Connector Sandbox ごと捨てられる', async () => {
    const { outcome } = await runScript(
      "await Promise.all([github.repository.get({ owner: 'o', repo: 'r' }), github.repository.get({ owner: 'o', repo: 'r' })]); return { wake: false }",
      300,
    )
    expect(outcome.kind).toBe('sandbox-failed')
  }, 60_000)
})
