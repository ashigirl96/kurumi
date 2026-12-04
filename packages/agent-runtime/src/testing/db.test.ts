import { afterEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import * as Drizzle from 'drizzle-orm/effect-sqlite-bun'
import { migrate } from 'drizzle-orm/effect-sqlite-bun/migrator'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { agentRuntimeMigrations } from '../migrations.ts'
import { Runtime } from '../runtime.ts'
import { type ConversationId, memoryConsolidations, sessions } from '../schema.ts'
import { makeSessionDirs } from '../session-setup.ts'
import { AgentRuntimeDb, ensureParent } from '../store.ts'
import { testDbLayer } from './db.ts'
import {
  type Harness,
  allTurns,
  disposeSandboxes,
  eventually,
  firstPrompt,
  harness,
  inherited,
  say,
} from './harness.ts'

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

  test('Agent が違う会話は別の親の会話になり、種類は受信に残した値か部屋の id から決まり、DM もチャンネルも threads の型になる', async () => {
    const { conversations } = await migratedConversations()
    expect(conversations.every((c) => c.thread_root === '' && c.parent_id === null)).toBe(true)
    expect(conversations.map((c) => [c.agent, c.room, c.kind, c.style, c.name])).toEqual([
      ['kurumi', 'C1', 'channel', 'threads', 'general'],
      ['kurumi', 'C2', 'channel', 'threads', null],
      ['kurumi', 'D1', 'dm', 'threads', '持ち主'],
      ['kurumi', 'G5', 'channel', 'threads', null],
      ['work', 'D1', 'dm', 'threads', null],
      ['work', 'D9', 'dm', 'threads', null],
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

/** `name` の前までを当てて `before` で行を入れ、最後までを当てた DB で Runtime を起こして `body` を流す */
const bootMigratedFrom = <A>(
  h: Harness,
  name: string,
  before: Effect.Effect<void, unknown, SqlClient.SqlClient>,
  body: Effect.Effect<A, unknown, Runtime | AgentRuntimeDb>,
) => {
  const earlier = migrationsWhere((n) => n < name)
  const migratedDb = AgentRuntimeDb.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const db = yield* Drizzle.makeWithDefaults()
          yield* migrate(db, { ...agentRuntimeMigrations, migrationsFolder: earlier })
          yield* before
          yield* migrate(db, agentRuntimeMigrations)
          yield* (yield* SqlClient.SqlClient)`PRAGMA foreign_keys = ON`
        }),
      ),
    ),
    Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' })),
  )
  return Effect.runPromise(
    body.pipe(Effect.provide(Runtime.layer(h.config).pipe(Layer.provideMerge(migratedDb)))),
  ).finally(() => rmSync(earlier, { recursive: true, force: true }))
}

afterEach(disposeSandboxes)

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

  test('更新の後の統合は、更新の前に統合した分の History を読み直さない', async () => {
    const h = harness(() => say('整えました'), {
      maintenance: { interval: '20 millis', nightHour: new Date().getHours() },
    })
    // 更新の前の統合は、今夜の始まりより前に済んでいる。
    const base = Date.now() - 2 * 86_400_000
    const at = (offset: number) => base + offset
    await bootMigratedFrom(
      h,
      '20261201170432',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO conversations (id, channel, agent, room, thread_root, kind, style, access) VALUES (1, 'chat', 'test-agent', 'c1', '', 'dm', 'timeline', 'user')`
        yield* sql`INSERT INTO sessions (id, conversation_id, status) VALUES ('s1', 1, 'ended')`
        yield* sql`INSERT INTO inbound_messages (id, conversation_id, platform_message_id, sender, sender_name, mentioned, body, received_at) VALUES (1, 1, 'm1', 'U1', '利用者', 0, '統合済みの話', ${at(1000)}), (2, 1, 'm2', 'U1', '利用者', 0, '統合より後の話', ${at(3000)})`
        yield* sql`INSERT INTO outbound_messages (id, session_id, kind, body, idempotency_key, state, created_at) VALUES (1, 's1', 'final', '統合済みの返事', 'k1', 'delivered', ${at(1500)}), (2, 's1', 'final', '統合より後の返事', 'k2', 'delivered', ${at(3500)})`
        yield* sql`INSERT INTO memory_consolidations (agent, backup, outcome, conflicts, started_at, ended_at) VALUES ('test-agent', 'b1', 'merged', '[]', ${at(2000)}, ${at(2500)})`
      }),
      Effect.gen(function* () {
        yield* Runtime
        yield* eventually(
          'consolidated',
          Effect.map(
            (yield* AgentRuntimeDb).select().from(memoryConsolidations),
            (rows) => rows.length === 2,
          ),
        )
      }),
    )
    const [, sources] = firstPrompt(h, 0).split('\n')
    expect(
      JSON.parse(sources!).flatMap((s: { messages: { text: string }[] }) =>
        s.messages.map((m) => m.text),
      ),
    ).toEqual(['統合より後の話', '統合より後の返事'])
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

const branchedAt = 1_000_000
const at = (offset: number) => branchedAt + offset

/** 分岐の手がかりを書き換える migration の前の形で、親の会話の 1 ターンと、そこから分岐したスレッドの Session を入れる */
const oldBranchHints = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`INSERT INTO conversations (id, channel, agent, room, thread_root, kind, style, access, resets) VALUES (1, 'chat', 'test-agent', 'c1', '', 'dm', 'timeline', 'user', 1)`
  for (const [id, root] of [
    [2, 'm1'],
    [3, 'm2'],
    [4, 'm3'],
    [5, 'm4'],
  ] as const)
    yield* sql`INSERT INTO conversations (id, channel, agent, room, thread_root, parent_id, kind, created_by, joined) VALUES (${id}, 'chat', 'test-agent', 'c1', ${root}, 1, 'dm', 'agent', 1)`
  yield* sql`INSERT INTO sessions (id, conversation_id, claude_session_id, after_reset, status) VALUES ('parent', 1, 'cli-parent', 1, 'active')`
  yield* sql`INSERT INTO turns (id, session_id, state, started_at, ended_at, last_assistant_uuid) VALUES (1, 'parent', 'completed', ${at(-200)}, ${at(0)}, 'u1')`
  yield* sql`INSERT INTO inbound_messages (conversation_id, platform_message_id, sender, mentioned, after_reset, body, received_at, turn_id, outcome) VALUES (1, 'm1', 'user', 0, 1, '長い作業をお願い', ${at(-100)}, 1, 'answered')`
  yield* sql`INSERT INTO inbound_messages (conversation_id, platform_message_id, sender, mentioned, after_reset, body, received_at, turn_id, outcome) VALUES (1, 'm9', 'user', 0, 1, '分岐の後の話', ${at(100)}, 1, 'answered')`
  yield* sql`INSERT INTO outbound_messages (session_id, turn_id, kind, body, idempotency_key, state, created_at) VALUES ('parent', 1, 'final', '引き継ぎます', 'k1', 'delivered', ${at(-50)})`
  const point = {
    parentSessionId: 'parent',
    parentClaudeSessionId: 'cli-parent',
    atUuid: 'u1',
    until: at(0),
  }
  const rows = [
    ['awaiting', 2, { ...point, handoff: '戻ってから始める' }],
    ['answered', 3, { ...point, rootBody: '根' }],
    ['rootOnly', 4, { rootBody: '根だけ' }],
    ['inheriting', 5, { parentId: 1, parentResets: 1, until: at(0) }],
  ] as const
  for (const [id, thread, fork] of rows)
    yield* sql`INSERT INTO sessions (id, conversation_id, claude_session_id, status, fork) VALUES (${id}, ${thread}, ${`cli-${id}`}, 'active', ${JSON.stringify(fork)})`
  yield* sql`INSERT INTO turns (id, session_id, state, started_at, ended_at) VALUES (2, 'answered', 'completed', ${at(10)}, ${at(20)})`
})

const branchHintsMigration = '20261201174922'

describe('分岐の手がかりを書き換える migration', () => {
  test('会話記録の位置と根の本文を除いて、親の会話・Reset の世代・分岐の時点で持ち、Handoff は残す', async () => {
    const hints = await migratedFrom(
      branchHintsMigration,
      oldBranchHints,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const rows = yield* sql<{
          id: string
          fork: string
        }>`SELECT id, fork FROM sessions WHERE fork IS NOT NULL ORDER BY id`
        return Object.fromEntries(rows.map((r) => [r.id, JSON.parse(r.fork)]))
      }),
    )
    expect(hints).toEqual({
      awaiting: { parentId: 1, parentResets: 1, until: branchedAt, handoff: '戻ってから始める' },
      answered: { parentId: 1, parentResets: 1, until: branchedAt },
      // 分岐点の無かった Session は、今までどおり何も引き継がない。根は分岐の時点より後なので、最初のターンに添える。
      rootOnly: { parentId: 1, parentResets: 0, until: 0 },
      inheriting: { parentId: 1, parentResets: 1, until: branchedAt },
    })
  })

  test('更新の前に Handoff を待っていた Session は、更新の後に、分岐の時点までの本流と Handoff から 1 回だけ動く', async () => {
    const h = harness(() => say('はい'))
    // 更新の前のホストが、親の会話の Session を作ったときに置いた場所
    await Effect.runPromise(makeSessionDirs(h.config.agents['test-agent']!, { id: 'awaiting' }))
    const turns = await bootMigratedFrom(
      h,
      branchHintsMigration,
      oldBranchHints,
      Effect.gen(function* () {
        yield* Runtime
        yield* eventually(
          'awaiting session ran',
          Effect.map(allTurns, (rows) => rows.some((t) => t.id > 2 && t.state === 'completed')),
        )
        yield* Effect.sleep('300 millis')
        return yield* allTurns
      }),
    )
    expect(turns.filter((t) => t.id > 2).map((t) => [t.sessionId, t.state])).toEqual([
      ['awaiting', 'completed'],
    ])
    expect(h.sandbox.spawns).toHaveLength(1)
    const prompt = firstPrompt(h, 0)
    expect(prompt).toContain('戻ってから始める')
    expect(inherited(prompt).map((e) => e.text)).toEqual(['長い作業をお願い', '引き継ぎます'])
  })
})

describe('DM の型をスレッドに揃える migration', () => {
  test('DM の親の行だけがスレッドになり、チャンネルの timeline、スレッドの行、参照する行は残る', async () => {
    const rows = await migratedFrom(
      '20261203214524',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO conversations (id, channel, agent, room, thread_root, kind, style, access) VALUES (1, 'slack', 'kurumi', 'D1', '', 'dm', 'timeline', 'user'), (2, 'slack', 'kurumi', 'C1', '', 'channel', 'timeline', 'user')`
        yield* sql`INSERT INTO conversations (id, channel, agent, room, thread_root, parent_id, kind, joined, created_by) VALUES (3, 'slack', 'kurumi', 'D1', '1.1', 1, 'dm', 1, 'user')`
        yield* sql`INSERT INTO sessions (id, conversation_id, status) VALUES ('s1', 1, 'active')`
        yield* sql`INSERT INTO inbound_messages (conversation_id, platform_message_id, sender, mentioned, body, received_at) VALUES (1, 'm1', 'U1', 0, 'こんにちは', 1000)`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const conversations = yield* sql<{
          id: number
          style: string | null
          access: string | null
          parent_id: number | null
        }>`SELECT id, style, access, parent_id FROM conversations ORDER BY id`
        const referencing = yield* sql<{
          conversation_id: number
        }>`SELECT conversation_id FROM sessions`
        const inbound = yield* sql<{
          body: string
        }>`SELECT body FROM inbound_messages WHERE conversation_id = 1`
        return { conversations, referencing, inbound }
      }),
      '20261203214524',
    )
    expect(rows.conversations).toEqual([
      { id: 1, style: 'threads', access: 'user', parent_id: null },
      { id: 2, style: 'timeline', access: 'user', parent_id: null },
      { id: 3, style: null, access: null, parent_id: 1 },
    ])
    expect(rows.referencing).toEqual([{ conversation_id: 1 }])
    expect(rows.inbound).toEqual([{ body: 'こんにちは' }])
  })
})

describe('予定の回の根の送信を外す migration', () => {
  test('配達を待つ根（依頼の文）は配達せずに failed で終え、配達済みの根とほかの送信と回の行は残る', async () => {
    const rows = await migratedFrom(
      '20261204104807',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO conversations (id, channel, agent, room, thread_root, kind, style, access) VALUES (1, 'slack', 'kurumi', 'D1', '', 'dm', 'threads', 'user')`
        yield* sql`INSERT INTO sessions (id, conversation_id, status) VALUES ('s1', 1, 'active')`
        yield* sql`INSERT INTO schedules (id, agent, conversation_id, delivery, request, rule, registrant, registrant_is_user, late_limit_ms, created_at) VALUES (1, 'kurumi', 1, 'new-post', '依頼', '{}', 'U1', 1, 60000, 1000)`
        yield* sql`INSERT INTO outbound_messages (id, session_id, kind, body, idempotency_key, state) VALUES (50, 's1', 'notice', '依頼', 'occurrence-root:1', 'pending'), (51, 's1', 'notice', '依頼', 'occurrence-root:2', 'sending'), (52, 's1', 'notice', '依頼', 'occurrence-root:3', 'delivered'), (53, 's1', 'final', '返事', 'final:1', 'pending')`
        yield* sql`INSERT INTO occurrences (id, schedule_id, scheduled_at, recorded_at, outcome, root_outbound_id) VALUES (1, 1, 1000, 1000, 'woke', 50), (2, 1, 2000, 2000, 'woke', 51), (3, 1, 3000, 3000, 'woke', 52)`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const outbound = yield* sql<{
          id: number
          state: string
        }>`SELECT id, state FROM outbound_messages ORDER BY id`
        const occurrences = yield* sql<{ id: number }>`SELECT id FROM occurrences ORDER BY id`
        return { outbound, occurrences }
      }),
      '20261204104807',
    )
    expect(rows.outbound).toEqual([
      { id: 50, state: 'failed' },
      { id: 51, state: 'failed' },
      { id: 52, state: 'delivered' },
      { id: 53, state: 'pending' },
    ])
    expect(rows.occurrences).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
  })
})

describe('登録メッセージを予定のカードの置き場所に移す migration', () => {
  test('予定ごとに、投稿の残る最初の登録メッセージが置き場所になり、無ければ送信待ちの行、それも無ければ最初の行になる。ほかは書き直しの行になって、要約は依頼の最初の行で埋まる', async () => {
    const long = 'あ'.repeat(41)
    const rows = await migratedFrom(
      '20261204154853',
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO conversations (id, channel, agent, room, thread_root, kind, style, access) VALUES (1, 'slack', 'kurumi', 'D1', '', 'dm', 'threads', 'user')`
        yield* sql`INSERT INTO sessions (id, conversation_id, status) VALUES ('s1', 1, 'active')`
        yield* sql`INSERT INTO schedules (id, agent, conversation_id, request, rule, registrant, registrant_is_user, late_limit_ms, created_at) VALUES (1, 'kurumi', 1, '  依頼 1
続き', '{}', 'U1', 1, 60000, 1000), (2, 'kurumi', 1, ${long}, '{}', 'U1', 1, 60000, 1000), (3, 'kurumi', 1, '依頼 3', '{}', 'U1', 1, 60000, 1000), (4, 'kurumi', 1, '依頼 4', '{}', 'U1', 1, 60000, 1000), (5, 'kurumi', 1, '依頼 5', '{}', 'U1', 1, 60000, 1000)`
        yield* sql`INSERT INTO outbound_messages (id, session_id, kind, body, idempotency_key, schedule_id, state) VALUES (50, 's1', 'schedule', '', 'schedule:1:0', 1, 'failed'), (51, 's1', 'schedule', '', 'schedule:1:1', 1, 'delivered'), (52, 's1', 'schedule', '', 'schedule:1:2', 1, 'pending'), (53, 's1', 'schedule', '', 'schedule:2:0', 2, 'pending'), (54, 's1', 'final', '返事', 'final:1', NULL, 'delivered'), (55, 's1', 'schedule', '', 'schedule:3:0', 3, 'delivered'), (56, 's1', 'schedule', '', 'schedule:3:1', 3, 'pending'), (57, 's1', 'schedule', '', 'schedule:4:0', 4, 'failed'), (58, 's1', 'schedule', '', 'schedule:4:1', 4, 'pending'), (59, 's1', 'schedule', '', 'schedule:5:0', 5, 'failed'), (60, 's1', 'schedule', '', 'schedule:5:1', 5, 'failed')`
        yield* sql`INSERT INTO outbound_posts (outbound_id, conversation_id, platform_message_id) VALUES (51, 1, '1.1'), (55, 1, '1.2')`
      }),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return {
          cards: yield* sql<{
            schedule_id: number
            turn_id: number | null
            outbound_id: number
          }>`SELECT schedule_id, turn_id, outbound_id FROM schedule_cards ORDER BY schedule_id`,
          kinds: yield* sql<{
            id: number
            kind: string
          }>`SELECT id, kind FROM outbound_messages ORDER BY id`,
          summaries: yield* sql<{ summary: string }>`SELECT summary FROM schedules ORDER BY id`,
          columns: (yield* sql<{ name: string }>`PRAGMA table_info(schedules)`).map((c) => c.name),
        }
      }),
    )
    expect(rows.cards).toEqual([
      { schedule_id: 1, turn_id: null, outbound_id: 51 },
      { schedule_id: 2, turn_id: null, outbound_id: 53 },
      { schedule_id: 3, turn_id: null, outbound_id: 55 },
      { schedule_id: 4, turn_id: null, outbound_id: 58 },
      { schedule_id: 5, turn_id: null, outbound_id: 59 },
    ])
    expect(rows.kinds).toEqual([
      { id: 50, kind: 'schedule-refresh' },
      { id: 51, kind: 'schedule' },
      { id: 52, kind: 'schedule-refresh' },
      { id: 53, kind: 'schedule' },
      { id: 54, kind: 'final' },
      { id: 55, kind: 'schedule' },
      { id: 56, kind: 'schedule-refresh' },
      { id: 57, kind: 'schedule-refresh' },
      { id: 58, kind: 'schedule' },
      { id: 59, kind: 'schedule' },
      { id: 60, kind: 'schedule-refresh' },
    ])
    expect(rows.summaries).toEqual([
      { summary: '依頼 1' },
      { summary: `${'あ'.repeat(40)}…` },
      { summary: '依頼 3' },
      { summary: '依頼 4' },
      { summary: '依頼 5' },
    ])
    expect(rows.columns).not.toContain('preview')
  })
})
