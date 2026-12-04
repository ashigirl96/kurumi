import { randomUUID } from 'node:crypto'

import type { CheckFailure, CheckJob, CheckVerdict } from '@kurumi/agent-runtime/check-verdict'
import type { Connectors, HostReply } from '@kurumi/agent-runtime/connectors'
import type { Connection, ConnectorRef } from '@kurumi/connections/model'
import type { CredentialGateway } from '@kurumi/credential-gateway/gateway'
import { ownerKey } from '@kurumi/credential-gateway/request'
import { Effect } from 'effect'
import { z } from 'zod'

export type CheckRunnerDeps = {
  readonly gateway: Pick<CredentialGateway, 'registerCheck' | 'revoke'>
  readonly connectors: Connectors
  /** `entrance.ts` と同じ。その Agent の Assignment にある Connection だけ */
  readonly assigned: (agent: string, name: string) => Promise<Connection | undefined>
  /** 外から足した Connector の木が pin と合わなければ投げる */
  readonly verifyPin: (ref: ConnectorRef) => void
  /** 確認の全体の時間。既定は 30 秒で、試験だけが縮める */
  readonly timeoutMs?: number
}

const defaultTimeoutMs = 30_000
const maxThrownChars = 200

// 本文は `{ wake: false }` か `{ wake: true, note? }` だけを返せる。`return` を書き忘れた本文は null になり、ここで断る
const maxNoteBytes = 4096
const Result = z.union([
  z.strictObject({ wake: z.literal(false) }),
  z.strictObject({
    wake: z.literal(true),
    note: z
      .string()
      .refine((s) => Buffer.byteLength(s) <= maxNoteBytes)
      .optional(),
  }),
])

const failed = (failure: CheckFailure): CheckVerdict => ({ kind: 'failed', failure })

/** Host が見た事実を先に使い、本文の値は最後に見る。そうしないと、本文が失敗を捕まえて見送ると、上流が落ちている間の出来事を見落とす */
export const makeCheckRunner =
  (deps: CheckRunnerDeps) =>
  async (job: CheckJob): Promise<CheckVerdict> => {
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
      let unknown = false
      let upstream: number | undefined
      const request = async (raw: unknown): Promise<HostReply> => {
        const reply = await Effect.runPromise(call.submit(raw))
        if (reply.kind === 'refused') refusal = reply.refusal.kind
        else if (reply.kind === 'unknown') unknown = true
        else if (reply.status >= 500 || reply.status === 429) upstream = reply.status
        return reply
      }

      // 試しは登録しているターンの番号を持つので、そのターン自身の Connector Sandbox と鍵が重ならないようにする
      const sandboxOwner =
        job.owner.kind === 'trial'
          ? `trial:${job.owner.turnId}:${randomUUID()}`
          : ownerKey({ occurrenceId: job.owner.occurrenceId })
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        deps.connectors.call(
          { owner: sandboxOwner, connectionId: connection.id, connector },
          context.scope,
          { id: call.id, script: job.script, input: job.input },
          request,
        ),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), deps.timeoutMs ?? defaultTimeoutMs)
        }),
      ]).finally(() => clearTimeout(timer))

      if (refusal !== undefined) return failed({ kind: 'refused', refusal })
      if (unknown) return failed({ kind: 'unknown' })
      if (upstream !== undefined) return failed({ kind: 'upstream', status: upstream })
      if (outcome === 'timeout') return failed({ kind: 'timeout' })
      if (outcome.kind === 'sandbox-failed') return failed({ kind: 'sandbox-failed' })
      if (!outcome.ok)
        return failed({
          kind: 'threw',
          message: (outcome.error.split('\n')[0] ?? '').slice(0, maxThrownChars),
        })
      const result = Result.safeParse(outcome.value)
      if (!result.success) return failed({ kind: 'bad-result' })
      return result.data.wake
        ? { kind: 'wake', ...(result.data.note !== undefined && { note: result.data.note }) }
        : { kind: 'quiet' }
    } finally {
      // 取り消しが、開いた呼び出しと Connector Sandbox を閉じる
      await Effect.runPromise(deps.gateway.revoke(token))
    }
  }
