import { randomUUID } from 'node:crypto'

import { and, eq, isNull, lt, or } from 'drizzle-orm'
import { Data, Effect } from 'effect'

import { slackApps, slackConfig } from './schema.ts'
import { seal, unseal } from './seal.ts'
import { ConnectionStore, type StoreDb, StoreError, isUniqueViolation } from './store.ts'

const configAad = 'slack-config'

/** 貸し出しは、`tooling.tokens.rotate` の 1 回の呼び出しより十分長くする。切れたら、別のプロセスが引き継ぐ */
export const configLeaseMs = 60_000

export type SlackConfig = {
  readonly teamId: string
  readonly accessToken: string
  readonly refreshToken: string | null
  readonly expiresAt: Date | null
}

/**
 * `sealed` は、読んだ時点の封。作り直しの貸し出しを、読んだ値のままのときだけ取るために使う。
 * `rotating` は、切れていない貸し出しを、別の呼び出しが持っていること
 */
export type OpenedSlackConfig = SlackConfig & {
  readonly sealed: Buffer
  readonly rotating: boolean
}

export class AppRecordTaken extends Data.TaggedError('AppRecordTaken')<{
  readonly agent: string
}> {}

type S<A, E = never> = Effect.Effect<A, E | StoreError, ConnectionStore>

const sync = <A>(use: (store: { db: StoreDb; key: Buffer }) => A): S<A> =>
  Effect.gen(function* () {
    const store = yield* ConnectionStore
    return yield* Effect.try({ try: () => use(store), catch: (cause) => new StoreError({ cause }) })
  })

const sealedOf = (key: Buffer, held: Pick<SlackConfig, 'accessToken' | 'refreshToken'>) =>
  seal(key, configAad, {
    accessToken: held.accessToken,
    ...(held.refreshToken !== null && { refreshToken: held.refreshToken }),
  })

const heldOf = (value: unknown) => {
  const record = typeof value === 'object' && value !== null ? value : {}
  const accessToken = Reflect.get(record, 'accessToken')
  const refreshToken = Reflect.get(record, 'refreshToken')
  if (typeof accessToken !== 'string') throw new Error('the sealed Slack config is malformed')
  return { accessToken, refreshToken: typeof refreshToken === 'string' ? refreshToken : null }
}

/** 置き換える。貸し出しは捨てる */
export const putSlackConfig = (input: SlackConfig): S<void> =>
  sync(({ db, key }) => {
    const row = {
      teamId: input.teamId,
      sealed: sealedOf(key, input),
      expiresAt: input.expiresAt,
      leaseId: null,
      leaseUntil: null,
      updatedAt: new Date(),
    }
    db.insert(slackConfig)
      .values({ id: 1, ...row })
      .onConflictDoUpdate({ target: slackConfig.id, set: row })
      .run()
  })

export const openSlackConfig: S<OpenedSlackConfig | undefined> = sync(({ db, key }) => {
  const [row] = db.select().from(slackConfig).all()
  if (!row) return undefined
  return {
    teamId: row.teamId,
    expiresAt: row.expiresAt,
    sealed: row.sealed,
    rotating: row.leaseUntil !== null && row.leaseUntil > new Date(),
    ...heldOf(unseal(key, configAad, row.sealed)),
  }
})

export const removeSlackConfig: S<boolean> = sync(
  ({ db }) => db.delete(slackConfig).returning().all().length > 0,
)

/** 読んだ封のままのときだけ取れる。読んだ後に別の作り直しが終わっていたら、取れない */
export const claimConfigLease = (sealed: Buffer, now: Date): S<string | undefined> =>
  sync(({ db }) => {
    const lease = randomUUID()
    const claimed = db
      .update(slackConfig)
      .set({ leaseId: lease, leaseUntil: new Date(now.getTime() + configLeaseMs) })
      .where(
        and(
          eq(slackConfig.sealed, sealed),
          or(isNull(slackConfig.leaseUntil), lt(slackConfig.leaseUntil, now)),
        ),
      )
      .run().changes
    return claimed === 1 ? lease : undefined
  })

export const releaseConfigLease = (lease: string): S<void> =>
  sync(({ db }) => {
    db.update(slackConfig)
      .set({ leaseId: null, leaseUntil: null })
      .where(eq(slackConfig.leaseId, lease))
      .run()
  })

/**
 * 貸し出しを持つ呼び出しか、読んだ封のままの保管にだけ書ける。
 * 貸し出しが切れて別の呼び出しに移っても、新しい対は、古い refresh token で得た唯一のものなので、封が変わるまでは捨てない。false は、別の呼び出しが先に書いたとき
 */
export const finishConfigRotation = (
  lease: string,
  read: Buffer,
  next: Pick<SlackConfig, 'accessToken' | 'refreshToken' | 'expiresAt'>,
): S<boolean> =>
  sync(
    ({ db, key }) =>
      db
        .update(slackConfig)
        .set({
          sealed: sealedOf(key, next),
          expiresAt: next.expiresAt,
          leaseId: null,
          leaseUntil: null,
          updatedAt: new Date(),
        })
        .where(or(eq(slackConfig.leaseId, lease), eq(slackConfig.sealed, read)))
        .run().changes === 1,
  )

export type SlackApp = typeof slackApps.$inferSelect

/** 同じ Agent の 2 つ目は、書かずに断る */
export const recordSlackApp = (input: Omit<SlackApp, 'createdAt'>): S<void, AppRecordTaken> =>
  Effect.gen(function* () {
    const { db } = yield* ConnectionStore
    yield* Effect.try({
      try: () =>
        void db
          .insert(slackApps)
          .values({ ...input, createdAt: new Date() })
          .run(),
      catch: (cause) =>
        isUniqueViolation(cause)
          ? new AppRecordTaken({ agent: input.agent })
          : new StoreError({ cause }),
    })
  })

export const findSlackApp = (
  by: { agent: string } | { connectionName: string },
): S<SlackApp | undefined> =>
  sync(({ db }) =>
    db
      .select()
      .from(slackApps)
      .where(
        'agent' in by
          ? eq(slackApps.agent, by.agent)
          : eq(slackApps.connectionName, by.connectionName),
      )
      .all()
      .at(0),
  )

export const listSlackApps: S<SlackApp[]> = sync(({ db }) =>
  db.select().from(slackApps).orderBy(slackApps.createdAt).all(),
)

export const removeSlackApp = (agent: string): S<void> =>
  sync(({ db }) => void db.delete(slackApps).where(eq(slackApps.agent, agent)).run())
