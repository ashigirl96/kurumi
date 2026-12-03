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

/** 外から足した Connector の Route を全部の Connection から外す。宛先・Credential・Assignment には触れない。外した数を返す */
export const removeConnectorRoute = (
  connector: string,
): Effect.Effect<number, StoreError, ConnectionStore> =>
  Effect.gen(function* () {
    const { db } = yield* ConnectionStore
    return yield* Effect.try({
      try: () =>
        db.transaction((tx) => {
          let removed = 0
          for (const row of tx.select().from(connections).all()) {
            const route = row.routes.connector
            if (route?.connector.origin !== 'added' || route.connector.name !== connector) continue
            const { connector: _gone, ...routes } = row.routes
            tx.update(connections)
              .set({ routes, updatedAt: new Date() })
              .where(eq(connections.id, row.id))
              .run()
            removed += 1
          }
          return removed
        }),
      catch: (cause) => new StoreError({ cause }),
    })
  })

/** OAuth の宣言は OAuth の Connection にだけ足せる。足せないなら理由を返す。scope の差は断る理由にしない */
export const oauthMismatch = (connection: Connection, candidate: RouteCandidate): string | null =>
  candidate.oauthScopes !== undefined && !connection.oauth
    ? `this connector authenticates with OAuth, but connection ${connection.name} does not; make a connection with \`kurumi connection connect\``
    : null

/** 宣言が求める scope のうち、Connection が持たないもの。利用者に見せるだけで、Route の条件にしない */
export const missingScopes = (connection: Connection, candidate: RouteCandidate) => {
  const have = new Set((connection.oauth?.scope ?? '').split(/\s+/))
  return (candidate.oauthScopes ?? []).filter((s) => !have.has(s))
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
