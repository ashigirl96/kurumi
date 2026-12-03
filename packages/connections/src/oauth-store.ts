import { randomUUID } from 'node:crypto'

import { eq, sql } from 'drizzle-orm'
import { Data, Effect } from 'effect'

import type { Connection, OAuthClient } from './model.ts'
import { appOf, clientAad, connectionAad } from './oauth-refresh.ts'
import { type Endpoints, type OAuthApp, type Tokens, parseEndpoint } from './oauth.ts'
import { connections, oauthClients } from './schema.ts'
import { seal } from './seal.ts'
import {
  ConnectionStore,
  type NewConnection,
  NameTaken,
  NoSuchConnection,
  type StoreDb,
  StoreError,
  publicOf,
} from './store.ts'

export class ClientNameTaken extends Data.TaggedError('ClientNameTaken')<{
  readonly name: string
}> {}
export class NoSuchClient extends Data.TaggedError('NoSuchClient')<{ readonly name: string }> {}
export class ClientInUse extends Data.TaggedError('ClientInUse')<{
  readonly name: string
  readonly by: readonly string[]
}> {}
export class NotOAuth extends Data.TaggedError('NotOAuth')<{ readonly name: string }> {}

type S<A, E = never> = Effect.Effect<A, E | StoreError, ConnectionStore>

const sync = <A>(use: (store: { db: StoreDb; key: Buffer }) => A): S<A> =>
  Effect.gen(function* () {
    const store = yield* ConnectionStore
    return yield* Effect.try({ try: () => use(store), catch: (cause) => new StoreError({ cause }) })
  })

type ClientRow = typeof oauthClients.$inferSelect

const publicClient = (row: ClientRow): OAuthClient => ({
  name: row.name,
  clientId: row.clientId,
  authorizationEndpoint: row.authorizationEndpoint,
  tokenEndpoint: row.tokenEndpoint,
  isPublic: row.isPublic,
  authorizeParams: row.authorizeParams,
})

const isUniqueViolation = (e: unknown): boolean =>
  e instanceof Error &&
  (('code' in e && e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') ||
    ('code' in e && e.code === 'SQLITE_CONSTRAINT_UNIQUE') ||
    (e.cause !== undefined && isUniqueViolation(e.cause)))

export const listOAuthClients: S<readonly OAuthClient[]> = sync(({ db }) =>
  db.select().from(oauthClients).orderBy(oauthClients.name).all().map(publicClient),
)

/** 同意と更新に使う、開封した形。secret が null なのは公開クライアント */
export const readOAuthClient = (
  name: string,
): S<
  { readonly client: OAuthClient; readonly app: OAuthApp; readonly endpoints: Endpoints },
  NoSuchClient
> =>
  Effect.gen(function* () {
    const { db, key } = yield* ConnectionStore
    const [row] = yield* sync(() =>
      db.select().from(oauthClients).where(eq(oauthClients.name, name)).all(),
    )
    if (!row) return yield* new NoSuchClient({ name })
    const app = yield* Effect.try({
      try: () => appOf(key, row),
      catch: (cause) => new StoreError({ cause }),
    })
    return {
      client: publicClient(row),
      app,
      endpoints: { authorization: row.authorizationEndpoint, token: row.tokenEndpoint },
    }
  })

/** secret が null なら公開クライアント。endpoint は利用者が確かめた値で、https だけ。authorizeParams は `authorizeParamsOf` の結果 */
export const addOAuthClient = (input: {
  readonly name: string
  readonly clientId: string
  readonly endpoints: Endpoints
  readonly secret: string | null
  readonly authorizeParams?: string
}): S<OAuthClient, ClientNameTaken> =>
  Effect.gen(function* () {
    const { db, key } = yield* ConnectionStore
    const now = new Date()
    return yield* Effect.try({
      try: () => {
        const [row] = db
          .insert(oauthClients)
          .values({
            name: input.name,
            clientId: input.clientId,
            authorizationEndpoint: parseEndpoint(input.endpoints.authorization),
            tokenEndpoint: parseEndpoint(input.endpoints.token),
            isPublic: input.secret === null,
            authorizeParams: input.authorizeParams ?? '',
            secret:
              input.secret === null
                ? null
                : seal(key, clientAad(input.name), { secret: input.secret }),
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .all()
        if (!row) throw new Error('the insert returned no row')
        return publicClient(row)
      },
      catch: (cause) =>
        isUniqueViolation(cause)
          ? new ClientNameTaken({ name: input.name })
          : new StoreError({ cause }),
    })
  })

/** endpoint を変えると、このクライアントを使う Connection は、`connection reconnect` で確かめ直すまで送らない。足す値は次の同意から効く */
export const updateOAuthClient = (
  name: string,
  change: Partial<Endpoints> & { readonly authorizeParams?: string },
): S<OAuthClient, NoSuchClient> =>
  Effect.gen(function* () {
    const row = yield* sync(({ db }) => {
      const [changed] = db
        .update(oauthClients)
        .set({
          ...(change.authorization !== undefined && {
            authorizationEndpoint: parseEndpoint(change.authorization),
          }),
          ...(change.token !== undefined && { tokenEndpoint: parseEndpoint(change.token) }),
          ...(change.authorizeParams !== undefined && {
            authorizeParams: change.authorizeParams,
          }),
          updatedAt: new Date(),
        })
        .where(eq(oauthClients.name, name))
        .returning()
        .all()
      return changed
    })
    return row ? publicClient(row) : yield* new NoSuchClient({ name })
  })

/** 鍵を捨てた後に、公開でないクライアントの secret を入れ直す */
export const replaceOAuthSecret = (name: string, secret: string): S<OAuthClient, NoSuchClient> =>
  Effect.gen(function* () {
    const { db, key } = yield* ConnectionStore
    const row = yield* sync(
      () =>
        db
          .update(oauthClients)
          .set({
            secret: seal(key, clientAad(name), { secret }),
            isPublic: false,
            updatedAt: new Date(),
          })
          .where(eq(oauthClients.name, name))
          .returning()
          .all()[0],
    )
    return row ? publicClient(row) : yield* new NoSuchClient({ name })
  })

export const removeOAuthClient = (name: string): S<void, NoSuchClient | ClientInUse> =>
  Effect.gen(function* () {
    const used = yield* sync(({ db }) =>
      db
        .select({ name: connections.name })
        .from(connections)
        .where(eq(connections.oauthClient, name))
        .all(),
    )
    if (used.length > 0) return yield* new ClientInUse({ name, by: used.map((u) => u.name) })
    const removed = yield* sync(({ db }) =>
      db.delete(oauthClients).where(eq(oauthClients.name, name)).returning().all(),
    )
    if (removed.length === 0) return yield* new NoSuchClient({ name })
    return undefined
  })

const heldOf = (tokens: Tokens) => ({
  value: tokens.accessToken,
  refreshToken: tokens.refreshToken,
})

/** 同意を終えた後に作る。確かめた endpoint は、そのときのクライアントの値を写す */
export const addOAuthConnection = (
  input: Omit<NewConnection, 'account' | 'model' | 'verify'> & {
    readonly client: string
    readonly scope: string
  },
  tokens: Tokens,
): S<Connection, NameTaken | NoSuchClient> =>
  Effect.gen(function* () {
    const { db, key } = yield* ConnectionStore
    const now = new Date()
    return yield* Effect.try({
      try: () => {
        const [client] = db
          .select()
          .from(oauthClients)
          .where(eq(oauthClients.name, input.client))
          .all()
        if (!client) throw new NoSuchClient({ name: input.client })
        const [row] = db
          .insert(connections)
          .values({
            id: input.id ?? randomUUID(),
            name: input.name,
            service: input.service,
            destinations: input.destinations,
            routes: input.routes,
            credential: seal(key, connectionAad(input.name), heldOf(tokens)),
            oauthClient: client.name,
            oauthScope: input.scope,
            oauthAuthorizationEndpoint: client.authorizationEndpoint,
            oauthTokenEndpoint: client.tokenEndpoint,
            oauthExpiresAt: tokens.expiresAt,
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .all()
        if (!row) throw new Error('the insert returned no row')
        return publicOf(row)
      },
      catch: (cause) =>
        cause instanceof NoSuchClient
          ? cause
          : isUniqueViolation(cause)
            ? new NameTaken({ name: input.name })
            : new StoreError({ cause }),
    })
  })

/** 再接続。名前と id は同じ行のまま、値と確かめた endpoint だけを替える。止めた Connection は止めたまま */
export const reconnectOAuth = (
  name: string,
  tokens: Tokens,
  scope?: string,
): S<Connection, NoSuchConnection | NotOAuth> =>
  Effect.gen(function* () {
    const { db, key } = yield* ConnectionStore
    const outcome = yield* sync(() => {
      const [row] = db.select().from(connections).where(eq(connections.name, name)).all()
      if (!row) return 'missing' as const
      const [client] = db
        .select()
        .from(oauthClients)
        .where(eq(oauthClients.name, row.oauthClient ?? ''))
        .all()
      if (!client) return 'not-oauth' as const
      const [changed] = db
        .update(connections)
        .set({
          credential: seal(key, connectionAad(name), heldOf(tokens)),
          oauthAuthorizationEndpoint: client.authorizationEndpoint,
          oauthTokenEndpoint: client.tokenEndpoint,
          oauthExpiresAt: tokens.expiresAt,
          oauthLeaseId: null,
          oauthLeaseUntil: null,
          ...(scope === undefined ? {} : { oauthScope: scope }),
          state: sql`CASE WHEN ${connections.state} = 'stopped' THEN 'stopped' ELSE 'usable' END`,
          updatedAt: new Date(),
        })
        .where(eq(connections.name, name))
        .returning()
        .all()
      return changed ?? ('missing' as const)
    })
    if (outcome === 'missing') return yield* new NoSuchConnection({ name })
    if (outcome === 'not-oauth') return yield* new NotOAuth({ name })
    return publicOf(outcome)
  })
