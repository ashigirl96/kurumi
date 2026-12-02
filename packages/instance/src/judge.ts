import type { HostPort } from '@kurumi/connections/model'
import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'

import { type decisions, type rules, assignments } from './schema.ts'
import { type I, InstanceDb } from './store.ts'

export type Decision = (typeof decisions)[number]
export type RuleRow = typeof rules.$inferSelect

/** 判断の材料。Host が実際に送る要求から作る。クエリと本文は入らない */
export type RequestShape = HostPort & { readonly method: string; readonly path: string }

/** rule が undefined なら、決め手は Default Decision */
export type Verdict =
  | { readonly kind: 'unassigned' }
  | { readonly kind: 'decided'; readonly decision: Decision; readonly rule: RuleRow | undefined }

/** 判断の入口はこれ 1 つ。Rule を当てるのは #110 で、今は Default Decision だけを返す */
export const judge = (agent: string, connectionId: string, _shape: RequestShape): I<Verdict> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    const [row] = yield* db
      .select({ decision: assignments.defaultDecision })
      .from(assignments)
      .where(and(eq(assignments.agent, agent), eq(assignments.connectionId, connectionId)))
    return row === undefined
      ? { kind: 'unassigned' as const }
      : { kind: 'decided' as const, decision: row.decision, rule: undefined }
  })
