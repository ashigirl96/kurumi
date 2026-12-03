import type { HostPort } from '@kurumi/connections/model'
import { and, eq } from 'drizzle-orm'
import { Effect } from 'effect'

import { agents, cliRoutes, egressHosts, type egressPolicies } from './schema.ts'
import { type I, SettingsDb } from './store.ts'

export type EgressPolicy = (typeof egressPolicies)[number]

/** 絞った Agent で通るのは、`cli_routes` の宛先と `egress_hosts` のホスト（port は見ない）。Agent が無ければ断る */
export const egress = (agent: string, to: HostPort): I<'allow' | 'deny'> =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    const [row] = yield* db
      .select({ policy: agents.egress })
      .from(agents)
      .where(eq(agents.name, agent))
    if (row?.policy === 'open') return 'allow' as const
    if (row === undefined) return 'deny' as const
    const [routed] = yield* db
      .select({ host: cliRoutes.host })
      .from(cliRoutes)
      .where(
        and(eq(cliRoutes.agent, agent), eq(cliRoutes.host, to.host), eq(cliRoutes.port, to.port)),
      )
    if (routed) return 'allow' as const
    const [added] = yield* db
      .select({ host: egressHosts.host })
      .from(egressHosts)
      .where(and(eq(egressHosts.agent, agent), eq(egressHosts.host, to.host)))
    return added ? ('allow' as const) : ('deny' as const)
  })

export const setEgress = (agent: string, policy: EgressPolicy): I<void> =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    yield* db.update(agents).set({ egress: policy }).where(eq(agents.name, agent))
  })

export const addEgressHost = (agent: string, host: string): I<void> =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    yield* db.insert(egressHosts).values({ agent, host }).onConflictDoNothing()
  })

export const removeEgressHost = (agent: string, host: string): I<boolean> =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    const rows = yield* db
      .delete(egressHosts)
      .where(and(eq(egressHosts.agent, agent), eq(egressHosts.host, host)))
      .returning()
    return rows.length > 0
  })

export const listEgressHosts: I<readonly { readonly agent: string; readonly host: string }[]> =
  Effect.gen(function* () {
    const db = yield* SettingsDb
    return yield* db.select().from(egressHosts).orderBy(egressHosts.agent, egressHosts.host)
  })
