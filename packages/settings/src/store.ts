import { defineRelations, eq } from 'drizzle-orm'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { Context, Effect, Layer } from 'effect'
import type { SqlError } from 'effect/sql'

import * as schema from './schema.ts'
import {
  agents,
  channels,
  defaultOccurrenceSlots,
  defaultScheduleDays,
  defaultScheduleLimit,
  homeSettings,
  slackUser,
} from './schema.ts'

const relations = defineRelations(schema)

export class SettingsDb extends Context.Service<
  SettingsDb,
  Effect.Success<ReturnType<typeof Drizzle.makeWithDefaults<typeof relations>>>
>()('@kurumi/settings/SettingsDb') {
  static readonly layer = Layer.effect(SettingsDb, Drizzle.makeWithDefaults({ relations }))
}

export type AgentSettings = Partial<
  Pick<
    typeof agents.$inferInsert,
    'model' | 'gitName' | 'gitEmail' | 'egress' | 'scheduleLimit' | 'scheduleDays'
  >
>

export const ensureAgent = (name: string) =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    yield* db.insert(agents).values({ name }).onConflictDoNothing()
  })

export const listAgents = Effect.gen(function* () {
  const db = yield* SettingsDb
  return yield* db.select().from(agents)
})

export const updateAgent = (name: string, settings: AgentSettings) =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    if (Object.keys(settings).length > 0)
      yield* db.update(agents).set(settings).where(eq(agents.name, name))
  })

/** Agent の行を消す。その Channel・Assignment・CLI の Route・Rule・Egress のホストは、外部キーで一緒に消える */
export const removeAgent = (name: string) =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    yield* db.delete(agents).where(eq(agents.name, name))
  })

export const getAgentScheduleLimits = (name: string) =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    const [row] = yield* db.select().from(agents).where(eq(agents.name, name))
    return {
      active: row?.scheduleLimit ?? defaultScheduleLimit,
      days: row?.scheduleDays ?? defaultScheduleDays,
    }
  })

export const setChannel = (agent: string, connectionId: string) =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    yield* db
      .insert(channels)
      .values({ agent, connectionId })
      .onConflictDoUpdate({ target: channels.agent, set: { connectionId } })
  })

export const removeChannel = (agent: string) =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    yield* db.delete(channels).where(eq(channels.agent, agent))
  })

export const listChannels = Effect.gen(function* () {
  const db = yield* SettingsDb
  return yield* db.select().from(channels)
})

export const setSlackUser = (userId: string) =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    yield* db
      .insert(slackUser)
      .values({ id: 1, userId })
      .onConflictDoUpdate({ target: slackUser.id, set: { userId } })
  })

export const getSlackUser = Effect.gen(function* () {
  const db = yield* SettingsDb
  return (yield* db.select().from(slackUser))[0]?.userId
})

export const setOccurrenceSlots = (slots: number) =>
  Effect.gen(function* () {
    const db = yield* SettingsDb
    yield* db
      .insert(homeSettings)
      .values({ id: 1, occurrenceSlots: slots })
      .onConflictDoUpdate({ target: homeSettings.id, set: { occurrenceSlots: slots } })
  })

export const getOccurrenceSlots = Effect.gen(function* () {
  const db = yield* SettingsDb
  return (yield* db.select().from(homeSettings))[0]?.occurrenceSlots ?? defaultOccurrenceSlots
})

type DbError = Effect.Error<ReturnType<typeof ensureAgent>> | SqlError.SqlError

export type I<A, E = never> = Effect.Effect<A, E | DbError, SettingsDb>
