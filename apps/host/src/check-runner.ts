import { randomUUID } from 'node:crypto'

import type { Connectors, HostReply } from '@kurumi/agent-runtime/sandbox/connectors'
import type {
  CheckFailure,
  CheckJob,
  CheckState,
  CheckVerdict,
} from '@kurumi/agent-runtime/schedule/check-verdict'
import type { Connection, ConnectorRef } from '@kurumi/connections/model'
import type { CredentialGateway } from '@kurumi/credential-gateway/gateway'
import { ownerKey } from '@kurumi/credential-gateway/request'
import { Effect } from 'effect'
import { z } from 'zod'

export type CheckRunnerDeps = {
  readonly gateway: Pick<CredentialGateway, 'registerCheck' | 'revoke'>
  readonly connectors: Connectors
  readonly assigned: (agent: string, name: string) => Promise<Connection | undefined>
  readonly verifyPin: (ref: ConnectorRef) => void
  readonly timeoutMs?: number
}

const defaultTimeoutMs = 30_000
const maxThrownChars = 200

const maxNoteBytes = 4096
const maxStateBytes = 4096
const state = z
  .json()
  .refine((s) => Buffer.byteLength(JSON.stringify(s)) <= maxStateBytes)
  .optional()
const Result = z.union([
  z.strictObject({ wake: z.literal(false), state }),
  z.strictObject({
    wake: z.literal(true),
    state,
    note: z
      .string()
      .refine((s) => Buffer.byteLength(s) <= maxNoteBytes)
      .optional(),
  }),
])

const afterTrialWrite: HostReply = {
  kind: 'refused',
  refusal: {
    kind: 'trial-write',
    message: '登録の前の試しは、最初の書き込みで終わった。この要求は送っていない。',
  },
}

const failed = (failure: CheckFailure): CheckVerdict => ({ kind: 'failed', failure })

/** 本文が失敗を捕まえて見送っても上流の障害を見落とさないよう、Host が見た事実を本文の値より先に使う */
export const makeCheckRunner =
  (deps: CheckRunnerDeps) =>
  async (job: CheckJob): Promise<CheckVerdict> => {
    const startedAt = Date.now()
    const connection = await deps.assigned(job.agent, job.connection)
    if (!connection) return failed({ kind: 'unassigned' })
    const connector = connection.routes.connector?.connector
    if (!connector) return failed({ kind: 'no-connector' })
    try {
      deps.verifyPin(connector)
    } catch {
      return failed({ kind: 'sandbox-failed' })
    }

    const token = randomUUID()
    const context = await Effect.runPromise(
      deps.gateway.registerCheck({
        token,
        agent: job.agent,
        owner:
          job.owner.kind === 'trial'
            ? { kind: 'trial', turnId: job.owner.turnId }
            : { kind: 'occurrence', occurrenceId: job.owner.occurrenceId },
      }),
    )
    try {
      const opened = await Effect.runPromise(
        context
          .openCall({ connectionId: connection.id, connector, action: 'wake-check' })
          .pipe(Effect.result),
      )
      if (opened._tag === 'Failure')
        return failed({ kind: 'refused', refusal: opened.failure.kind })
      const call = opened.success

      let refusal: string | undefined
      let wrote = false
      let unknown = false
      let upstream: number | undefined
      const stop = Promise.withResolvers<'stopped'>()
      const request = async (raw: unknown): Promise<HostReply> => {
        if (wrote) return afterTrialWrite
        const reply = await Effect.runPromise(call.submit(raw))
        if (reply.kind === 'refused') {
          if (reply.refusal.kind === 'trial-write') {
            wrote = true
            stop.resolve('stopped')
          } else refusal = reply.refusal.kind
        } else if (reply.kind === 'unknown') unknown = true
        else if (reply.status >= 500 || reply.status === 429) upstream = reply.status
        return reply
      }

      // 試しは登録しているターンの番号を持つので、そのターン自身の Connector Sandbox と鍵が重ならないようにする
      const sandboxOwner =
        job.owner.kind === 'trial'
          ? `trial:${job.owner.turnId}:${randomUUID()}`
          : ownerKey({ occurrenceId: job.owner.occurrenceId })
      const remaining = (deps.timeoutMs ?? defaultTimeoutMs) - (Date.now() - startedAt)
      if (remaining <= 0) return failed({ kind: 'timeout' })
      const timer = setTimeout(() => stop.resolve('stopped'), remaining)
      const outcome = await Promise.race([
        deps.connectors.call(
          { owner: sandboxOwner, connectionId: connection.id, connector },
          context.scope,
          { id: call.id, script: job.script, input: job.input },
          request,
        ),
        stop.promise,
      ]).finally(() => clearTimeout(timer))

      if (refusal !== undefined) return failed({ kind: 'refused', refusal })
      if (unknown) return failed({ kind: 'unknown' })
      if (upstream !== undefined) return failed({ kind: 'upstream', status: upstream })
      // 書き込みで止めた印は「そこまで確かめた」ことなので、その前に見た失敗があればそちらが勝つ
      if (wrote) return failed({ kind: 'refused', refusal: 'trial-write' })
      if (outcome === 'stopped') return failed({ kind: 'timeout' })
      if (outcome.kind === 'sandbox-failed') return failed({ kind: 'sandbox-failed' })
      if (!outcome.ok)
        return failed({
          kind: 'threw',
          message: (outcome.error.split('\n')[0] ?? '').slice(0, maxThrownChars),
        })
      const result = Result.safeParse(outcome.value)
      if (!result.success) return failed({ kind: 'bad-result' })
      const kept = result.data.state === undefined ? {} : { state: result.data.state as CheckState }
      return result.data.wake
        ? {
            kind: 'wake',
            ...(result.data.note !== undefined && { note: result.data.note }),
            ...kept,
          }
        : { kind: 'quiet', ...kept }
    } finally {
      await Effect.runPromise(deps.gateway.revoke(token))
    }
  }
