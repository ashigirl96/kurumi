import { nameRule } from '@kurumi/connections/model'
import { type Agent, AgentNotFound, AgentRejected } from '@kurumi/host-api'
import { Effect } from 'effect'

import type { AgentDeletionOperations } from './agent-deletion.ts'
import type { KurumiDb } from './db/kurumi-db.ts'
import { messageOf } from './message-of.ts'

export type AgentOperations = AgentDeletionOperations & {
  readonly listAgents: Effect.Effect<readonly Agent[]>
  readonly createAgent: (name: string) => Effect.Effect<Agent, AgentRejected>
  readonly setDefaultAgent: (name: string) => Effect.Effect<Agent, AgentNotFound>
}

/** 名前から id への引き。省いたときの Default Agent は Host が決める */
export const agentIdOf = (
  db: Pick<KurumiDb, 'agentIdOf' | 'defaultAgentId'>,
  name: string | undefined,
) =>
  name === undefined
    ? Effect.succeed(db.defaultAgentId())
    : Effect.fromNullishOr(db.agentIdOf(name)).pipe(
        Effect.mapError(() => new AgentNotFound({ name })),
      )

const toAgent = (a: ReturnType<KurumiDb['agents']>[number]): Agent => ({
  name: a.name,
  createdAt: a.createdAt,
  default: a.default,
})

export const makeAgents = (
  db: KurumiDb,
  now: () => number,
): Omit<AgentOperations, 'deleteAgent'> => ({
  listAgents: Effect.sync(() => db.agents().map(toAgent)),

  createAgent: (name) =>
    Effect.try({
      try: () => {
        if (!nameRule.test(name)) throw new Error(`invalid agent name: ${name}`)
        const existing = db.agentRecord(name)
        if (existing !== undefined)
          throw new Error(
            existing.deleting
              ? `an Agent named ${name} is being deleted; its name can be used again once the deletion ends`
              : `an Agent named ${name} exists`,
          )
        db.insertAgent({ id: crypto.randomUUID(), name, createdAt: now() })
        return toAgent(db.agents().find((a) => a.name === name)!)
      },
      catch: (e) => new AgentRejected({ message: messageOf(e) }),
    }),

  setDefaultAgent: (name) =>
    agentIdOf(db, name).pipe(
      Effect.map((id) => {
        db.setDefaultAgent(id)
        return toAgent(db.agents().find((a) => a.name === name)!)
      }),
    ),
})
