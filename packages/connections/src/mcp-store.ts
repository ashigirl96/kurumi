import { eq } from 'drizzle-orm'
import { Effect } from 'effect'

import type { Connection, McpRoute } from './model.ts'
import { connections } from './schema.ts'
import { ConnectionStore, NoSuchConnection, StoreError } from './store.ts'

export class NoDestination extends Error {}

/**
 * `routes.mcp` を書く。URL の宛先が、Connection がすでに確かめた宛先（付け方つき）であることを、書く行で確かめる。
 * 呼ぶ側は、`exclusive` の中で、見せた比べ方の後に読み直して呼ぶ。
 */
export const setMcpRoute = (
  name: string,
  route: McpRoute,
): Effect.Effect<Connection, NoSuchConnection | StoreError, ConnectionStore> =>
  Effect.gen(function* () {
    const { db } = yield* ConnectionStore
    const row = yield* Effect.try({
      try: () => db.select().from(connections).where(eq(connections.name, name)).all()[0],
      catch: (cause) => new StoreError({ cause }),
    })
    if (!row) return yield* new NoSuchConnection({ name })
    if (!row.destinations.some((d) => d.host === route.url.host && d.port === route.url.port))
      return yield* new StoreError({
        cause: new NoDestination(`${route.url.host}:${route.url.port}`),
      })
    const routes = { ...row.routes, mcp: route }
    yield* Effect.try({
      try: () =>
        db
          .update(connections)
          .set({ routes, updatedAt: new Date() })
          .where(eq(connections.name, name))
          .run(),
      catch: (cause) => new StoreError({ cause }),
    })
    return {
      id: row.id,
      name: row.name,
      service: row.service,
      account: row.account,
      model: row.model,
      state: row.state,
      destinations: row.destinations,
      routes,
      verify: row.verify,
    }
  })
