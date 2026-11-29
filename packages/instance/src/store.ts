import { defineRelations, eq } from 'drizzle-orm'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { Context, Effect, Layer } from 'effect'

import * as schema from './schema.ts'
import { type CredentialPurpose, agentCredentials, agents, slackConnection } from './schema.ts'

const relations = defineRelations(schema)

export class InstanceDb extends Context.Service<
  InstanceDb,
  Effect.Success<ReturnType<typeof Drizzle.makeWithDefaults<typeof relations>>>
>()('@kurumi/instance/InstanceDb') {
  static readonly layer = Layer.effect(InstanceDb, Drizzle.makeWithDefaults({ relations }))
}

export type AgentSettings = Partial<
  Pick<typeof agents.$inferInsert, 'model' | 'gitName' | 'gitEmail'>
>

export const ensureAgent = (name: string) =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    yield* db.insert(agents).values({ name }).onConflictDoNothing()
  })

export const listAgents = Effect.gen(function* () {
  const db = yield* InstanceDb
  return yield* db.select().from(agents)
})

export const updateAgent = (name: string, settings: AgentSettings) =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    if (Object.keys(settings).length > 0)
      yield* db.update(agents).set(settings).where(eq(agents.name, name))
  })

export const assignCredential = (agent: string, purpose: CredentialPurpose, credentialId: string) =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    yield* db
      .insert(agentCredentials)
      .values({ agent, purpose, credentialId })
      .onConflictDoUpdate({
        target: [agentCredentials.agent, agentCredentials.purpose],
        set: { credentialId },
      })
  })

export const listAgentCredentials = Effect.gen(function* () {
  const db = yield* InstanceDb
  return yield* db.select().from(agentCredentials)
})

export const connectSlack = (credentialId: string, userId: string) =>
  Effect.gen(function* () {
    const db = yield* InstanceDb
    yield* db
      .insert(slackConnection)
      .values({ id: 1, credentialId, userId })
      .onConflictDoUpdate({ target: slackConnection.id, set: { credentialId, userId } })
  })

export const getSlackConnection = Effect.gen(function* () {
  const db = yield* InstanceDb
  return (yield* db.select().from(slackConnection))[0]
})
