import { type SQL, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import type { ConversationId } from './schema.ts'
import { AgentRuntimeDb } from './store.ts'

// 見える範囲は、引く側の親の会話の今の利用許可で決める。
// 利用者のみの会話は同じ Agent のすべての会話、それ以外は同じ親の会話の中だけ。
const visibleTo = (caller: ConversationId) => sql`exists (
  select 1 from conversations me
  join conversations mp on mp.id = coalesce(me.parent_id, me.id)
  where me.id = ${caller} and c.agent = me.agent
    and (mp.access = 'user' or coalesce(c.parent_id, c.id) = mp.id))`

// trigram は 3 文字未満の語を引けないので、その語は LIKE で探す。
const trigramMin = 3

// 利用者の入力は MATCH の構文として読まれないよう、語ごとに引用する。LIKE では `%` と `_` を逃がす。
const matches = (source: string, alias: string, body: SQL, term: string): SQL =>
  Array.from(term).length >= trigramMin
    ? sql`${sql.raw(alias)}.id in (select ref from search_index where source = ${source} and search_index match ${`"${term.replaceAll('"', '""')}"`})`
    : sql`${body} like ${`%${term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`} escape '\\'`

export type Hit = {
  readonly source: 'history' | 'digest'
  readonly from: 'user' | 'agent' | null
  readonly name: string | null
  /** 送り手が利用許可を持つか。History の受信だけ */
  readonly allowed: boolean | null
  readonly conversation: {
    readonly id: number
    readonly name: string | null
    readonly threadRoot: string | null
  }
  /** Digest だけ */
  readonly version: number | null
  readonly afterReset: number
  readonly at: string
  readonly text: string
}

type Row = {
  source: 'inbound' | 'outbound' | 'digest'
  name: string | null
  from_user: number | null
  version: number | null
  after_reset: number
  at: number
  text: string
  conversation_id: number
  conversation_name: string | null
  thread_root: string
  access: string | null
}

const toHit = (row: Row): Hit => ({
  source: row.source === 'digest' ? 'digest' : 'history',
  from: row.source === 'inbound' ? 'user' : row.source === 'outbound' ? 'agent' : null,
  name: row.name,
  // 許可は発言のあった会話の親で決まる。引く側の許可ではない。
  allowed:
    row.source === 'inbound'
      ? row.access === 'everyone' || (row.access === 'user' && row.from_user === 1)
      : null,
  conversation: {
    id: row.conversation_id,
    name: row.conversation_name,
    threadRoot: row.thread_root === '' ? null : row.thread_root,
  },
  version: row.version,
  afterReset: row.after_reset,
  at: new Date(row.at).toISOString(),
  text: row.text,
})

// 3 つの出所の条件を差し込める形にそろえる。History の送信は、届いた、通知でないものだけ。
const rowsWhere = (
  caller: ConversationId,
  limit: number,
  where: { inbound: SQL; outbound: SQL; digest: SQL },
) =>
  sql`
  select h.*, c.name as conversation_name, c.thread_root as thread_root, p.access as access
  from (
    select 'inbound' as source, i.conversation_id, i.received_at as at, i.body as text,
      i.sender_name as name, i.from_user, null as version, i.after_reset
    from inbound_messages i join conversations c on c.id = i.conversation_id
    where ${visibleTo(caller)} and ${where.inbound}
    union all
    select 'outbound', s.conversation_id, o.created_at, o.body, null, null, null, s.after_reset
    from outbound_messages o join sessions s on s.id = o.session_id
      join conversations c on c.id = s.conversation_id
    where o.kind <> 'notice' and o.state = 'delivered' and ${visibleTo(caller)} and ${where.outbound}
    union all
    select 'digest', d.conversation_id, d.created_at, d.headline || char(10) || d.body, null, null,
      d.version, d.after_reset
    from digests d join conversations c on c.id = d.conversation_id
    where ${visibleTo(caller)} and ${where.digest}
  ) h
  join conversations c on c.id = h.conversation_id
  join conversations p on p.id = coalesce(c.parent_id, c.id)
  order by h.at desc limit ${limit}`

const excerptLength = 300

const excerpt = (text: string, term: string | undefined) => {
  const found = term === undefined ? -1 : text.toLowerCase().indexOf(term.toLowerCase())
  const from = Math.max(0, found - excerptLength / 3)
  return text.length <= excerptLength
    ? text
    : `${from > 0 ? '…' : ''}${text.slice(from, from + excerptLength)}…`
}

/** 語をすべて含むものを新しい順に返す。History は Digest の更新を待たずに最新まで引ける */
export const searchConversations = (caller: ConversationId, query: string, limit: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const terms = query.split(/\s+/).filter((t) => t !== '')
    if (terms.length === 0) return []
    const all = (source: string, alias: string, body: SQL) =>
      sql.join(
        terms.map((t) => matches(source, alias, body, t)),
        sql` and `,
      )
    const rows = yield* db.all<Row>(
      rowsWhere(caller, limit, {
        inbound: all('inbound', 'i', sql`i.body`),
        outbound: all('outbound', 'o', sql`o.body`),
        digest: all('digest', 'd', sql`(d.headline || char(10) || d.body)`),
      }),
    )
    return rows.map((row) => ({ ...toHit(row), text: excerpt(row.text, terms[0]) }))
  })

/** 1 つの会話の発言を、古い順に直近の `limit` 件。やり直しより前のものも入る */
export const readHistory = (caller: ConversationId, conversationId: number, limit: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db.all<Row>(
      rowsWhere(caller, limit, {
        inbound: sql`i.conversation_id = ${conversationId}`,
        outbound: sql`s.conversation_id = ${conversationId}`,
        digest: sql`0`,
      }),
    )
    return rows.map(toHit).toReversed()
  })

/** 1 つの会話の Digest。`version` が無ければ最新の版 */
export const readDigest = (caller: ConversationId, conversationId: number, version?: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const rows = yield* db.all<Row>(
      rowsWhere(caller, 1000, {
        inbound: sql`0`,
        outbound: sql`0`,
        digest: sql`d.conversation_id = ${conversationId} and (${version ?? null} is null or d.version = ${version ?? null})`,
      }),
    )
    return rows
      .map(toHit)
      .toSorted((a, b) => b.version! - a.version!)
      .slice(0, 1)
  })
