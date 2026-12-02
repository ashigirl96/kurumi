import { eq } from 'drizzle-orm'
import { Data, Effect } from 'effect'

import type { RouteCandidate } from './declaration.ts'
import type { Connection, Destination } from './model.ts'
import { connections } from './schema.ts'
import { ConnectionStore, NoSuchConnection, StoreError } from './store.ts'

/** Connection がすでに確かめた宛先を、別の付け方で使おうとした */
export class AttachConflict extends Data.TaggedError('AttachConflict')<{
  readonly host: string
  readonly port: number
}> {}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** 宛先を、確かめ済み・新しい・付け方の食い違いに分ける。保管の `connection` は秘密を含まない */
export const compareDestinations = (connection: Connection, candidate: RouteCandidate) =>
  candidate.destinations.map((d) => {
    const known = connection.destinations.find((x) => x.host === d.host && x.port === d.port)
    return {
      destination: d,
      status: known === undefined ? 'new' : same(known.attach, d.attach) ? 'known' : 'conflict',
    } as const
  })

/** OAuth の宣言は、宣言の scope を全部持つ OAuth の Connection にだけ足せる。足せないなら理由と直し方を返す */
export const oauthMismatch = (connection: Connection, candidate: RouteCandidate): string | null => {
  const needed = candidate.oauthScopes
  if (needed === undefined) return null
  if (!connection.oauth)
    return `this connector authenticates with OAuth, but connection ${connection.name} does not; make a connection with \`kurumi connection connect\``
  const have = new Set(connection.oauth.scope.split(/\s+/))
  const missing = needed.filter((s) => !have.has(s))
  return missing.length === 0
    ? null
    : `connection ${connection.name} lacks the scope ${missing.join(' ')}; add it with \`kurumi connection reconnect ${connection.name} --scope\``
}

/** 宛先と `routes.connector` を 1 つの更新で書く。呼ぶ側は、`exclusive` の中で、見せた比べ方の後に読み直して呼ぶ */
export const setConnectorRoute = (
  name: string,
  candidate: RouteCandidate,
): Effect.Effect<Connection, NoSuchConnection | AttachConflict | StoreError, ConnectionStore> =>
  Effect.gen(function* () {
    const { db } = yield* ConnectionStore
    const row = yield* Effect.try({
      try: () => db.select().from(connections).where(eq(connections.name, name)).all()[0],
      catch: (cause) => new StoreError({ cause }),
    })
    if (!row) return yield* new NoSuchConnection({ name })
    const destinations: Destination[] = [...row.destinations]
    for (const d of candidate.destinations) {
      const known = destinations.find((x) => x.host === d.host && x.port === d.port)
      if (known === undefined) destinations.push(d)
      else if (!same(known.attach, d.attach)) return yield* new AttachConflict(d)
    }
    const routes = { ...row.routes, connector: candidate.route }
    yield* Effect.try({
      try: () =>
        db
          .update(connections)
          .set({ destinations, routes, updatedAt: new Date() })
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
      destinations,
      routes,
      verify: row.verify,
    }
  })
