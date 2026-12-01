import { describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { agentRuntimeMigrations } from '../migrations.ts'
import { type ConversationId, sessions } from '../schema.ts'
import { AgentRuntimeDb, ensureParent } from '../store.ts'
import { testDbLayer } from './db.ts'

const conversation = (channel: string, agent: string) =>
  ensureParent({ channel, agent, room: 'c1', kind: 'dm', name: null })

const session = (
  id: string,
  conversationId: ConversationId,
  status: 'active' | 'ended' = 'active',
) => ({ id, conversationId, status })

const run = <A, E>(effect: Effect.Effect<A, E, AgentRuntimeDb>) =>
  Effect.runPromise(effect.pipe(Effect.provide(testDbLayer)))

const insertSessions = (...rows: ReturnType<typeof session>[]) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    for (const row of rows) yield* db.insert(sessions).values(row)
  })

describe('sessions の active 一意制約', () => {
  test('同じ会話に active を 2 つ入れると失敗する', async () => {
    const failure = await run(
      Effect.gen(function* () {
        const { id } = yield* conversation('slack', 'a')
        return yield* Effect.flip(insertSessions(session('s1', id), session('s2', id)))
      }),
    )
    expect(String(failure.cause)).toContain('UNIQUE')
  })

  test('片方が ended なら入る', async () => {
    await run(
      Effect.gen(function* () {
        const { id } = yield* conversation('slack', 'a')
        yield* insertSessions(session('s1', id, 'ended'), session('s2', id))
      }),
    )
  })

  test('channel が違えば別の会話なので、それぞれに active を入れられる', async () => {
    await run(
      Effect.gen(function* () {
        const slack = yield* conversation('slack', 'a')
        const discord = yield* conversation('discord', 'a')
        yield* insertSessions(session('s1', slack.id), session('s2', discord.id))
      }),
    )
  })

  test('Agent が違えば別の会話なので、それぞれに active を入れられる', async () => {
    await run(
      Effect.gen(function* () {
        const a = yield* conversation('slack', 'a')
        const b = yield* conversation('slack', 'b')
        yield* insertSessions(session('s1', a.id), session('s2', b.id))
      }),
    )
  })
})

const migrationsWhere = (keep: (name: string) => boolean) => {
  const folder = mkdtempSync(join(tmpdir(), 'kurumi-migrations-'))
  for (const name of readdirSync(agentRuntimeMigrations.migrationsFolder).filter(keep))
    cpSync(join(agentRuntimeMigrations.migrationsFolder, name), join(folder, name), {
      recursive: true,
    })
  return folder
}

/** `name` の前までを当てて `before` で行を入れ、`last`（既定は最後）までを当てて `after` で読む。`name` と `last` は migration の名前の頭の時刻。 */
const migratedFrom = <A>(
  name: string,
  before: Effect.Effect<void, unknown, SqlClient.SqlClient>,
  after: Effect.Effect<A, unknown, SqlClient.SqlClient>,
  last?: string,
) => {
  const earlier = migrationsWhere((n) => n < name)
  const later =
    last === undefined ? undefined : migrationsWhere((n) => n.slice(0, last.length) <= last)
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Drizzle.makeWithDefaults()
      yield* migrate(db, { ...agentRuntimeMigrations, migrationsFolder: earlier })
      yield* before
      yield* migrate(
        db,
        later ? { ...agentRuntimeMigrations, migrationsFolder: later } : agentRuntimeMigrations,
      )
      return yield* after
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  ).finally(() => {
    for (const folder of [earlier, later])
      if (folder) rmSync(folder, { recursive: true, force: true })
  })
}

describe('sessions の path 列を消す migration', () => {
  test('path 列を持つ既存の行を残したまま当たり、列が無くなる', async () => {
    const { kept, columns } = await migratedFrom(
      '20261129110248',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, config_dir, workspace_dir, home_dir, status) VALUES ('s1', 'slack', 'c1', 'a', '/cfg', '/work', '/home', 'active')`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const ids = yield* sql<{ id: string }>`SELECT id FROM sessions`
        const info = yield* sql<{ name: string }>`PRAGMA table_info(sessions)`
        return { kept: ids.map((r) => r.id), columns: info.map((c) => c.name) }
      }),
    )
    expect(kept).toEqual(['s1'])
    expect(columns).not.toContain('config_dir')
    expect(columns).not.toContain('workspace_dir')
    expect(columns).not.toContain('home_dir')
  })
})

describe('Agent をキーに含める migration', () => {
  test('既存の受信は同じ会話の Session の Agent を持ち、別の Agent は同じメッセージの受信と Session を並べて持てる', async () => {
    const rows = await migratedFrom(
      '20261130103408',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s1', 'slack', 'D1', 'mine', 'active')`
        yield* sql`INSERT INTO inbound_messages (channel, conversation, platform_message_id, sender, body, received_at) VALUES ('slack', 'D1', 'm1', 'u', '待っている', 0)`
        yield* sql`INSERT INTO inbound_messages (channel, conversation, platform_message_id, sender, body, received_at, outcome) VALUES ('slack', 'C9', 't1', 'u', '/stop', 0, 'answered')`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s2', 'slack', 'D1', 'work', 'active')`
        yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, body, received_at) VALUES ('slack', 'D1', 'work', 'm1', 'u', '同じメッセージ', 0)`
        return yield* sql<{
          platform_message_id: string
          agent: string
        }>`SELECT platform_message_id, agent FROM inbound_messages ORDER BY id`
      }),
      '20261130103408',
    )
    expect(rows.map((r) => [r.platform_message_id, r.agent])).toEqual([
      ['m1', 'mine'],
      ['t1', 'mine'],
      ['m1', 'work'],
    ])
  })
})

describe('利用許可を入れる migration', () => {
  test('Session を持つ会話は利用者のみになり、DM は表に載らず、待っている受信は利用者のものになる', async () => {
    const { levels, inbound } = await migratedFrom(
      '20261130110824',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s1', 'slack', 'C1', 'kurumi', 'ended')`
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s2', 'slack', 'C1', 'kurumi', 'active')`
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s3', 'slack', 'G1', 'kurumi', 'lost')`
        yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s4', 'slack', 'D1', 'kurumi', 'active')`
        yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, body, received_at) VALUES ('slack', 'C1', 'kurumi', 'm1', 'U1', '待っている', 0)`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return {
          levels: yield* sql<{
            conversation: string
            agent: string
            level: string
          }>`SELECT conversation, agent, level FROM access ORDER BY conversation`,
          inbound: yield* sql<{ from_user: number }>`SELECT from_user FROM inbound_messages`,
        }
      }),
      '20261130110824',
    )
    expect(levels.map((r) => `${r.conversation} ${r.agent} ${r.level}`)).toEqual([
      'C1 kurumi user',
      'G1 kurumi user',
    ])
    expect(inbound).toEqual([{ from_user: 1 }])
  })
})

const migratedConversations = () =>
  migratedFrom(
    '20261201082742',
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`INSERT INTO sessions (id, channel, conversation, agent, claude_session_id, status) VALUES ('s1', 'slack', 'D1', 'kurumi', 'cs1', 'active')`
      yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s2', 'slack', 'C1', 'kurumi', 'ended')`
      yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s3', 'slack', 'C1', 'kurumi', 'active')`
      yield* sql`INSERT INTO sessions (id, channel, conversation, agent, status) VALUES ('s4', 'slack', 'D1', 'work', 'lost')`
      yield* sql`INSERT INTO access (channel, conversation, agent, level) VALUES ('slack', 'C1', 'kurumi', 'everyone')`
      yield* sql`INSERT INTO access (channel, conversation, agent, level) VALUES ('slack', 'C2', 'kurumi', 'user')`
      yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, sender_name, from_user, conversation_kind, conversation_name, body, received_at, outcome) VALUES ('slack', 'D1', 'kurumi', '1.1', 'U1', '持ち主', 1, 'dm', '持ち主', 'こんにちは', 0, 'answered')`
      yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, sender_name, from_user, conversation_kind, conversation_name, body, received_at) VALUES ('slack', 'D1', 'kurumi', '1.2', 'U1', '持ち主', 1, 'dm', '持ち主', '待っている', 0)`
      yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, sender_name, from_user, conversation_kind, conversation_name, body, received_at) VALUES ('slack', 'C1', 'kurumi', '2.1', 'U2', 'Alice', 0, 'channel', 'general', '手伝って', 0)`
      yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, body, received_at, outcome) VALUES ('slack', 'G5', 'kurumi', 't1', 'U1', '/stop', 0, 'answered')`
      yield* sql`INSERT INTO inbound_messages (channel, conversation, agent, platform_message_id, sender, body, received_at) VALUES ('slack', 'D9', 'work', '1.1', 'U1', '種類の無い古い行', 0)`
    }),
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      return {
        conversations: yield* sql<{
          room: string
          agent: string
          thread_root: string
          parent_id: number | null
          kind: string
          name: string | null
          style: string
          access: string | null
        }>`SELECT room, agent, thread_root, parent_id, kind, name, style, access FROM conversations ORDER BY agent, room`,
        sessions: yield* sql<{
          id: string
          claude_session_id: string | null
          status: string
          agent: string
          room: string
        }>`SELECT s.id, s.claude_session_id, s.status, c.agent, c.room FROM sessions s JOIN conversations c ON c.id = s.conversation_id ORDER BY s.id`,
        inbound: yield* sql<{
          platform_message_id: string
          room: string
          body: string
          from_user: number
          mentioned: number
          outcome: string | null
        }>`SELECT i.platform_message_id, c.room, i.body, i.from_user, i.mentioned, i.outcome FROM inbound_messages i JOIN conversations c ON c.id = i.conversation_id ORDER BY i.id`,
        accessTables: (yield* sql<{
          name: string
        }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'access'`).length,
      }
    }),
  )

describe('会話の表を入れる migration', () => {
  test('Session と受信は、鍵が同じ親の会話の行に付いて、値のまま残る', async () => {
    const { sessions: kept, inbound } = await migratedConversations()
    expect(kept).toEqual([
      { id: 's1', claude_session_id: 'cs1', status: 'active', agent: 'kurumi', room: 'D1' },
      { id: 's2', claude_session_id: null, status: 'ended', agent: 'kurumi', room: 'C1' },
      { id: 's3', claude_session_id: null, status: 'active', agent: 'kurumi', room: 'C1' },
      { id: 's4', claude_session_id: null, status: 'active', agent: 'work', room: 'D1' },
    ])
    expect(inbound.map((r) => [r.platform_message_id, r.room, r.body, r.outcome])).toEqual([
      ['1.1', 'D1', 'こんにちは', 'answered'],
      ['1.2', 'D1', '待っている', null],
      ['2.1', 'C1', '手伝って', null],
      ['t1', 'G5', '/stop', 'answered'],
      ['1.1', 'D9', '種類の無い古い行', null],
    ])
    expect(inbound.map((r) => r.from_user)).toEqual([1, 1, 0, 1, 1])
  })

  test('Agent が違う会話は別の親の会話になり、種類は受信に残した値か部屋の id から決まり、DM は流れ、チャンネルは threads の型になる', async () => {
    const { conversations } = await migratedConversations()
    expect(conversations.every((c) => c.thread_root === '' && c.parent_id === null)).toBe(true)
    expect(conversations.map((c) => [c.agent, c.room, c.kind, c.style, c.name])).toEqual([
      ['kurumi', 'C1', 'channel', 'threads', 'general'],
      ['kurumi', 'C2', 'channel', 'threads', null],
      ['kurumi', 'D1', 'dm', 'timeline', '持ち主'],
      ['kurumi', 'G5', 'channel', 'threads', null],
      ['work', 'D1', 'dm', 'timeline', null],
      ['work', 'D9', 'dm', 'timeline', null],
    ])
  })

  test('利用許可は親の会話の列に移り、DM は利用者のみになり、access の表は無くなる', async () => {
    const { conversations, accessTables } = await migratedConversations()
    expect(conversations.map((c) => [c.agent, c.room, c.access])).toEqual([
      ['kurumi', 'C1', 'everyone'],
      ['kurumi', 'C2', 'user'],
      ['kurumi', 'D1', 'user'],
      ['kurumi', 'G5', null],
      ['work', 'D1', 'user'],
      ['work', 'D9', 'user'],
    ])
    expect(accessTables).toBe(0)
  })

  test('チャンネルの受信とスラッシュコマンドの行は、メンションがあったものとして残る', async () => {
    const { inbound } = await migratedConversations()
    expect(inbound.map((r) => [r.platform_message_id, r.mentioned])).toEqual([
      ['1.1', 0],
      ['1.2', 0],
      ['2.1', 1],
      ['t1', 1],
      ['1.1', 0],
    ])
  })
})

describe('History から組み直す migration', () => {
  test('既存の送信の時刻は、そのターンの終わり（無ければ始まり）、ターンの無い送信は、同じ Session の直前の送信の時刻になる', async () => {
    const rows = await migratedFrom(
      '20261201120032',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO turns (id, session_id, state, started_at, ended_at) VALUES (1, 's1', 'completed', 1000, 2000)`
        yield* sql`INSERT INTO turns (id, session_id, state, started_at) VALUES (2, 's1', 'running', 3000)`
        yield* sql`INSERT INTO outbound_messages (session_id, turn_id, kind, body, idempotency_key, state) VALUES ('s1', 1, 'final', '終わったターン', 'k1', 'delivered')`
        yield* sql`INSERT INTO outbound_messages (session_id, turn_id, kind, body, idempotency_key, state) VALUES ('s1', NULL, 'notice', 'ターンの無い送信', 'k2', 'delivered')`
        yield* sql`INSERT INTO outbound_messages (session_id, turn_id, kind, body, idempotency_key, state) VALUES ('s1', 2, 'progress', '動いているターン', 'k3', 'delivered')`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* sql<{
          body: string
          created_at: number
        }>`SELECT body, created_at FROM outbound_messages ORDER BY id`
      }),
      '20261201120032',
    )
    expect(rows.map((r) => [r.body, r.created_at])).toEqual([
      ['終わったターン', 2000],
      ['ターンの無い送信', 2000],
      ['動いているターン', 3000],
    ])
  })
})

describe('Memory の統合の読み始めを History の位置に移す migration', () => {
  test('更新の前の統合は、それを始めた時刻までの受信と送信を読んだものになる', async () => {
    const rows = await migratedFrom(
      '20261201170432',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO inbound_messages (id, conversation_id, platform_message_id, sender, mentioned, body, received_at) VALUES (1, 1, 'm1', 'U1', 0, '統合の前', 1000), (2, 1, 'm2', 'U1', 0, '統合の後', 3000)`
        yield* sql`INSERT INTO outbound_messages (id, session_id, kind, body, idempotency_key, state, created_at) VALUES (1, 's1', 'final', '統合の前', 'k1', 'delivered', 1500), (2, 's1', 'final', '統合の後', 'k2', 'delivered', 3500)`
        yield* sql`INSERT INTO memory_consolidations (agent, backup, outcome, conflicts, started_at, ended_at) VALUES ('a', 'b1', 'merged', '[]', 2000, 2500)`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* sql<{
          last_inbound_id: number
          last_outbound_id: number
        }>`SELECT last_inbound_id, last_outbound_id FROM memory_consolidations`
      }),
      '20261201170432',
    )
    expect(rows).toEqual([{ last_inbound_id: 1, last_outbound_id: 1 }])
  })
})

const values = (rows: readonly { readonly v: unknown }[]) => rows.map((r) => r.v)

describe('Digest をなくす migration', () => {
  test('Digest と目次の記録と索引の行を消し、History と統合の記録と整理のターンの契機は残す', async () => {
    const after = await migratedFrom(
      '20261201173039',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO conversations (id, channel, agent, room, thread_root, kind, style, compacted_at) VALUES (1, 'slack', 'a', 'c1', '', 'dm', 'timeline', 1000)`
        yield* sql`INSERT INTO sessions (id, conversation_id, status) VALUES ('s1', 1, 'active')`
        yield* sql`INSERT INTO inbound_messages (id, conversation_id, platform_message_id, sender, mentioned, body, received_at) VALUES (1, 1, 'm1', 'U1', 0, '残る受信', 1000)`
        yield* sql`INSERT INTO outbound_messages (id, session_id, kind, body, idempotency_key, state, created_at) VALUES (1, 's1', 'final', '残る返事', 'k1', 'delivered', 1500)`
        yield* sql`INSERT INTO turns (id, session_id, state, maintenance) VALUES (1, 's1', 'completed', 'idle'), (2, 's1', 'completed', 'reset'), (3, 's1', 'completed', 'memory')`
        yield* sql`INSERT INTO digests (conversation_id, version, headline, body, after_reset, turn_id, created_at) VALUES (1, 1, '消える見出し', '消える本文', 0, 1, 2000)`
        yield* sql`INSERT INTO digest_deliveries (session_id, conversation_id, version) VALUES ('s1', 1, 1)`
        yield* sql`INSERT INTO memory_consolidations (agent, backup, outcome, conflicts, last_inbound_id, last_outbound_id, started_at, ended_at) VALUES ('a', 'b1', 'merged', '[]', 1, 1, 2000, 2500)`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return {
          objects: values(
            yield* sql<{
              v: string
            }>`SELECT name AS v FROM sqlite_master WHERE name LIKE '%digest%'`,
          ),
          columns: values(
            yield* sql<{ v: string }>`SELECT name AS v FROM pragma_table_info('conversations')`,
          ),
          indexed: (yield* sql<{
            source: string
            body: string
          }>`SELECT source, body FROM search_index ORDER BY source`).map((r) => [r.source, r.body]),
          inbound: values(yield* sql<{ v: string }>`SELECT body AS v FROM inbound_messages`),
          outbound: values(yield* sql<{ v: string }>`SELECT body AS v FROM outbound_messages`),
          consolidations: yield* sql<{
            last_inbound_id: number
            last_outbound_id: number
          }>`SELECT last_inbound_id, last_outbound_id FROM memory_consolidations`,
          maintenance: values(
            yield* sql<{ v: string }>`SELECT maintenance AS v FROM turns ORDER BY id`,
          ),
        }
      }),
    )
    expect(after.columns).not.toContain('compacted_at')
    expect({ ...after, columns: undefined }).toEqual({
      objects: [],
      columns: undefined,
      indexed: [
        ['inbound', '残る受信'],
        ['outbound', '残る返事'],
      ],
      inbound: ['残る受信'],
      outbound: ['残る返事'],
      consolidations: [{ last_inbound_id: 1, last_outbound_id: 1 }],
      maintenance: ['idle', 'reset', 'memory'],
    })
  })
})
