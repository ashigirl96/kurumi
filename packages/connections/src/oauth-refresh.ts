import { randomUUID } from 'node:crypto'

import { and, eq, isNull, lt, or } from 'drizzle-orm'
import type { SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite'

import type { Credential } from './model.ts'
import { type OAuthApp, Rejected, refresh, requestTimeoutMs } from './oauth.ts'
import { connections, oauthClients } from './schema.ts'
import { seal, unseal } from './seal.ts'

export const connectionAad = (name: string) => `connection:${name}`
export const clientAad = (name: string) => `oauth-client:${name}`

/** 貸し出しは、生きている更新（`requestTimeoutMs`）より長くする。切れたら、別のプロセスが引き継ぐ */
export const leaseMs = requestTimeoutMs * 3
/** 期限のこれだけ前から、期限切れと見て更新する */
const earlyMs = 30_000
const waitStepMs = 25
const waitTotalMs = leaseMs + 30_000

export type OAuthRead =
  | { readonly kind: 'credential'; readonly credential: Credential }
  | { readonly kind: 'unavailable'; readonly reason: 'missing' | 'stopped' | 'reconnect' }

export const appOf = (key: Buffer, client: typeof oauthClients.$inferSelect): OAuthApp => {
  if (client.isPublic) return { clientId: client.clientId, secret: null }
  if (client.secret === null)
    throw new Error(
      `the secret of oauth client ${client.name} is gone; run: kurumi oauth-client replace ${client.name}`,
    )
  const sealed = unseal(key, clientAad(client.name), client.secret)
  if (!isRecord(sealed) || typeof sealed.secret !== 'string')
    throw new Error(`the sealed secret of oauth client ${client.name} is malformed`)
  return { clientId: client.clientId, secret: sealed.secret }
}

type Held = { readonly value: string; readonly refreshToken: string | null }

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null

const heldOf = (x: unknown): Held => {
  if (!isRecord(x) || typeof x.value !== 'string')
    throw new Error('the sealed credential of the oauth connection is malformed')
  return {
    value: x.value,
    refreshToken: typeof x.refreshToken === 'string' ? x.refreshToken : null,
  }
}

const markReconnect = (db: SQLiteBunDatabase, where: ReturnType<typeof and>) =>
  db
    .update(connections)
    .set({ state: 'reconnect', oauthLeaseId: null, oauthLeaseUntil: null, updatedAt: new Date() })
    .where(where)
    .run()

/**
 * 期限切れなら、更新してから返す。更新は、貸し出しを取った 1 つの呼び出し（プロセスをまたぐ）だけが行い、
 * 取れなかった呼び出しは、間を空けて読み直す。トランザクションを持ったまま通信せず、同期で待たない。
 * 貸し出しを持つプロセスが落ちたら、貸し出しが切れた後に別のプロセスが古い更新用の値でやり直す。
 * 提供元が値を入れ替えた後だったなら、提供元が拒み、再接続が要る。
 */
export const readOAuth = async (
  { db, key }: { readonly db: SQLiteBunDatabase; readonly key: Buffer },
  id: string,
): Promise<OAuthRead> => {
  const deadline = Date.now() + waitTotalMs
  for (;;) {
    const [row] = db.select().from(connections).where(eq(connections.id, id)).all()
    if (!row) return { kind: 'unavailable', reason: 'missing' }
    if (row.state !== 'usable') return { kind: 'unavailable', reason: row.state }
    const [client] = db
      .select()
      .from(oauthClients)
      .where(eq(oauthClients.name, row.oauthClient ?? ''))
      .all()
    const sealed = row.credential
    // 確かめた写しと違う endpoint へは、更新用の値も付けた値も送らない
    if (
      !client ||
      sealed === null ||
      client.authorizationEndpoint !== row.oauthAuthorizationEndpoint ||
      client.tokenEndpoint !== row.oauthTokenEndpoint
    ) {
      markReconnect(db, and(eq(connections.id, id), eq(connections.state, 'usable')))
      return { kind: 'unavailable', reason: 'reconnect' }
    }
    const held = heldOf(unseal(key, connectionAad(row.name), sealed))
    const now = Date.now()
    if (row.oauthExpiresAt === null || row.oauthExpiresAt.getTime() - earlyMs > now)
      return { kind: 'credential', credential: { value: held.value } }
    if (held.refreshToken === null) {
      markReconnect(db, and(eq(connections.id, id), eq(connections.state, 'usable')))
      return { kind: 'unavailable', reason: 'reconnect' }
    }

    // 読んだ値のままのときだけ取れる。読んだ後に別の更新が終わっていたら、取れずに読み直す
    const lease = randomUUID()
    const claimed = db
      .update(connections)
      .set({ oauthLeaseId: lease, oauthLeaseUntil: new Date(now + leaseMs) })
      .where(
        and(
          eq(connections.id, id),
          eq(connections.credential, sealed),
          or(isNull(connections.oauthLeaseUntil), lt(connections.oauthLeaseUntil, new Date(now))),
        ),
      )
      .run().changes
    if (claimed === 0) {
      if (Date.now() >= deadline) throw new Error('timed out waiting for the token refresh')
      await Bun.sleep(waitStepMs)
      continue
    }

    const mine = and(eq(connections.id, id), eq(connections.oauthLeaseId, lease))
    let fresh
    try {
      fresh = await refresh(
        { authorization: client.authorizationEndpoint, token: client.tokenEndpoint },
        appOf(key, client),
        held.refreshToken,
      )
    } catch (e) {
      if (e instanceof Rejected) {
        markReconnect(db, mine)
        return { kind: 'unavailable', reason: 'reconnect' }
      }
      db.update(connections).set({ oauthLeaseId: null, oauthLeaseUntil: null }).where(mine).run()
      throw e
    }
    const next: Held = {
      value: fresh.accessToken,
      refreshToken: fresh.refreshToken ?? held.refreshToken,
    }
    const saved = db
      .update(connections)
      .set({
        credential: seal(key, connectionAad(row.name), next),
        oauthExpiresAt: fresh.expiresAt,
        oauthLeaseId: null,
        oauthLeaseUntil: null,
        updatedAt: new Date(),
      })
      .where(mine)
      .run().changes
    // 貸し出しが奪われた（引き継がれた、再接続された）ので、保管の今の値を読み直す
    if (saved === 1) return { kind: 'credential', credential: { value: next.value } }
  }
}
