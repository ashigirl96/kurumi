import type { HostPort } from '@kurumi/connections/model'
import { and, count, eq } from 'drizzle-orm'
import { Data, Effect } from 'effect'

import type { Decision } from './judge.ts'
import { assignments, channels, cliRoutes, rules } from './schema.ts'
import { type I, InstanceDb } from './store.ts'

export class CliRouteTaken extends Data.TaggedError('CliRouteTaken')<{
  readonly host: string
  readonly port: number
  readonly connectionId: string
}> {}

/** upsert なので、流し直しても同じ結果になる。同じ宛先を別の Connection が持っていれば、何も書かずに断る */
export const addAssignment = (input: {
  readonly agent: string
  readonly connectionId: string
  readonly defaultDecision: Decision
  readonly cli: readonly HostPort[]
}): I<void, CliRouteTaken> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    const { agent, connectionId, defaultDecision, cli } = input
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const routed = yield* tx.select().from(cliRoutes).where(eq(cliRoutes.agent, agent))
        const clash = routed.find(
          (r) =>
            r.connectionId !== connectionId &&
            cli.some((c) => c.host === r.host && c.port === r.port),
        )
        if (clash) yield* new CliRouteTaken(clash)
        yield* tx
          .insert(assignments)
          .values({ agent, connectionId, defaultDecision })
          .onConflictDoUpdate({
            target: [assignments.agent, assignments.connectionId],
            set: { defaultDecision },
          })
        if (cli.length > 0)
          yield* tx
            .insert(cliRoutes)
            .values(cli.map((c) => ({ agent, connectionId, host: c.host, port: c.port })))
            .onConflictDoNothing()
      }),
    )
  })

/** `only` が 'cli' なら CLI の Route だけを外す。Assignment を外すと、その Rule と CLI の Route も消える */
export const removeAssignment = (agent: string, connectionId: string, only?: 'cli'): I<void> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    if (only === 'cli')
      yield* db
        .delete(cliRoutes)
        .where(and(eq(cliRoutes.agent, agent), eq(cliRoutes.connectionId, connectionId)))
    else
      yield* db
        .delete(assignments)
        .where(and(eq(assignments.agent, agent), eq(assignments.connectionId, connectionId)))
  })

export type AssignmentRow = {
  readonly agent: string
  readonly connectionId: string
  readonly defaultDecision: Decision
  readonly cli: readonly HostPort[]
  readonly rules: number
}

export const listAssignments: I<readonly AssignmentRow[]> = Effect.gen(function* () {
  const db = yield* InstanceDb
  const rows = yield* db
    .select()
    .from(assignments)
    .orderBy(assignments.agent, assignments.connectionId)
  const routes = yield* db.select().from(cliRoutes).orderBy(cliRoutes.host, cliRoutes.port)
  const ruleCounts = yield* db
    .select({ agent: rules.agent, connectionId: rules.connectionId, n: count() })
    .from(rules)
    .groupBy(rules.agent, rules.connectionId)
  return rows.map((a) => ({
    agent: a.agent,
    connectionId: a.connectionId,
    defaultDecision: a.defaultDecision,
    cli: routes
      .filter((r) => r.agent === a.agent && r.connectionId === a.connectionId)
      .map((r) => ({ host: r.host, port: r.port })),
    rules: ruleCounts.find((r) => r.agent === a.agent && r.connectionId === a.connectionId)?.n ?? 0,
  }))
})

/** Assignment・CLI の Route・Rule の全部。Egress Policy は新しい Agent として絞るので写さない。`instance create --from` が写すもの */
export const exportPolicy = Effect.gen(function* () {
  const db = yield* InstanceDb
  return {
    assignments: yield* db.select().from(assignments),
    cliRoutes: yield* db.select().from(cliRoutes),
    rules: yield* db.select().from(rules),
  }
})

export type Policy = Effect.Success<typeof exportPolicy>

/** 先に `assignments` を入れ、それを指す表を後に入れる。Rule の id は付け直す */
export const importPolicy = (policy: Policy): I<void> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        if (policy.assignments.length > 0) yield* tx.insert(assignments).values(policy.assignments)
        if (policy.cliRoutes.length > 0) yield* tx.insert(cliRoutes).values(policy.cliRoutes)
        if (policy.rules.length > 0)
          yield* tx.insert(rules).values(
            policy.rules.map((r) => ({
              agent: r.agent,
              connectionId: r.connectionId,
              host: r.host,
              method: r.method,
              path: r.path,
              decision: r.decision,
              source: r.source,
              createdAt: r.createdAt,
            })),
          )
      }),
    )
  })

/** この Connection を使っている所。'agent kurumi' の形 */
export const usesOf = (connectionId: string): I<readonly string[]> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    const rows = yield* db
      .select({ agent: assignments.agent })
      .from(assignments)
      .where(eq(assignments.connectionId, connectionId))
    const channelRows = yield* db
      .select({ agent: channels.agent })
      .from(channels)
      .where(eq(channels.connectionId, connectionId))
    return [
      ...rows.map((r) => `agent ${r.agent}`),
      ...channelRows.map((r) => `channel of agent ${r.agent}`),
    ]
  })

/** Connection の id。CLI の Route に載っていなければ undefined */
export const cliRouteFor = (agent: string, to: HostPort): I<string | undefined> =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    const [row] = yield* db
      .select({ id: cliRoutes.connectionId })
      .from(cliRoutes)
      .where(
        and(eq(cliRoutes.agent, agent), eq(cliRoutes.host, to.host), eq(cliRoutes.port, to.port)),
      )
    return row?.id
  })
