import { afterEach, describe, expect, test } from 'bun:test'

import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

import { Runtime, Undeliverable } from './runtime.ts'
import {
  allConversations,
  allOutbound,
  allOutboundPosts,
  allSessions,
  deliveredRows,
  disposeSandboxes,
  doneStep,
  eventually,
  harness,
  recordingTs,
  timelineDm,
  inbound,
  run,
  say,
  send,
  toolResultErrors,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

describe('Runtime', () => {
  test('配達は、受け取った Agent の Channel の口を通り、設定を置き換えると次の配達から変わる', async () => {
    const h = harness((n) => say(`答え ${n}`))
    const sent: string[] = []
    const portFor = (label: string) => ({
      deliver: (m: { body: string }) => Effect.sync(() => void sent.push(`${label}:${m.body}`)),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm('c1', 'a')
        yield* timelineDm('c1', 'b')
        const runtime = yield* Runtime
        yield* runtime.setAgent('a', { ...h.config.agents.a!, channels: { chat: portFor('a1') } })
        yield* runtime.setAgent('b', { ...h.config.agents.b!, channels: { chat: portFor('b1') } })
        yield* runtime.receive(inbound('一', { agent: 'a' }))
        yield* runtime.receive(inbound('二', { agent: 'b' }))
        yield* eventually(
          'both delivered',
          Effect.sync(() => sent.length === 2),
        )
        yield* runtime.setAgent('a', { ...h.config.agents.a!, channels: { chat: portFor('a2') } })
        yield* runtime.receive(inbound('三', { agent: 'a' }))
        yield* eventually(
          'third delivered',
          Effect.sync(() => sent.length === 3),
        )
      }),
    )
    expect(sent.toSorted()).toEqual(['a1:答え 0', 'a2:答え 2', 'b1:答え 1'])
  })

  test('配達関数が届けられないと答えた行は、送り直さずに failed で終え、Session は続く', async () => {
    let attempts = 0
    const h = harness((n) => say(`答え ${n}`), {
      deliver: (m) =>
        Effect.suspend(() => {
          attempts++
          return m.body === '答え 0'
            ? Effect.fail(new Undeliverable({ reason: 'not_in_channel' }))
            : Effect.void
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('外された後'))
        yield* eventually(
          'failed',
          Effect.map(allOutbound, (rows) => rows[0]?.state === 'failed'),
        )
        yield* runtime.receive(inbound('招き直した後'))
        yield* eventually(
          'delivered',
          Effect.map(allOutbound, (rows) => rows[1]?.state === 'delivered'),
        )
        yield* Effect.sleep('1500 millis')
        expect((yield* allSessions).map((s) => s.status)).toEqual(['active'])
      }),
    )
    expect(attempts).toBe(2)
    expect(h.sandbox.spawns.map((s) => s.resume)).toEqual([false, true])
  })

  test('配達関数が 1 度失敗しても、後で配達されて delivered になる', async () => {
    let attempts = 0
    const succeeded: string[] = []
    const h = harness(() => say('届け直す'), {
      deliver: (m) =>
        Effect.suspend(() => {
          attempts++
          if (attempts === 1) return Effect.fail(new Error('チャンネルが落ちている'))
          succeeded.push(m.body)
          return Effect.void
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('届けて'))
        yield* eventually(
          'delivered',
          Effect.map(allOutbound, (rows) => rows.length === 1 && rows[0]?.state === 'delivered'),
        )
      }),
    )
    expect(attempts).toBe(2)
    expect(succeeded).toEqual(['届け直す'])
  })

  test('ある会話の配達が失敗し続けても、ほかの会話の行は届き、失敗した会話の中の順は保たれる', async () => {
    const succeeded: string[] = []
    const h = harness(
      (n) =>
        n === 0
          ? { first: { steps: [send('途中経過'), { kind: 'say', text: '最後の文' }] } }
          : say('別の会話の答え'),
      {
        deliver: (m) =>
          Effect.suspend(() => {
            if (m.room === 'broken' && !succeeded.includes('別の会話の答え'))
              return Effect.fail(new Error('この会話には届かない'))
            succeeded.push(m.body)
            return Effect.void
          }),
      },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('やって', { room: 'broken' }))
        yield* eventually(
          'broken rows written',
          Effect.map(allOutbound, (rows) => rows.length === 2),
        )
        yield* runtime.receive(inbound('こちらも', { room: 'working' }))
        yield* deliveredRows(3)
      }),
    )
    expect(succeeded).toEqual(['別の会話の答え', '途中経過', '最後の文'])
  })

  test('配達関数が返らなくても、時間切れで失敗と同じに扱い、ほかの会話の行は届き、後で配達し直される', async () => {
    let stuck = true
    const succeeded: string[] = []
    const h = harness((n) => say(n === 0 ? '止まった会話の答え' : '別の会話の答え'), {
      deliveryTimeout: '200 millis',
      deliver: (m) =>
        Effect.suspend(() => {
          if (m.room === 'stuck' && stuck) {
            stuck = false
            return Effect.never
          }
          succeeded.push(m.body)
          return Effect.void
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('やって', { room: 'stuck' }))
        yield* eventually(
          'stuck delivery started',
          Effect.sync(() => !stuck),
        )
        yield* runtime.receive(inbound('こちらも', { room: 'working' }))
        yield* deliveredRows(2)
      }),
    )
    expect(succeeded).toEqual(['別の会話の答え', '止まった会話の答え'])
  })

  test('配達関数が返した ts は、送信メッセージの部分ごとに、その会話の行と共に残り、届かなかった配達の分は残らない', async () => {
    let attempts = 0
    const h = harness(() => ({ first: { steps: [send('途中経過'), doneStep] } }), {
      deliver: recordingTs((m) =>
        Effect.suspend(() => {
          attempts++
          return attempts === 1
            ? Effect.fail(new Error('チャンネルが落ちている'))
            : Effect.succeed([`${m.id}a`, `${m.id}b`])
        }),
      ),
    })
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('届けて'))
        yield* deliveredRows(2)
        const [conversation] = yield* allConversations
        expect(
          (yield* allOutboundPosts).map((r) => [
            r.outboundId,
            r.conversationId,
            r.platformMessageId,
          ]),
        ).toEqual([
          [1, conversation!.id, '1a'],
          [1, conversation!.id, '1b'],
          [2, conversation!.id, '2a'],
          [2, conversation!.id, '2b'],
        ])
      }),
    )
  })

  test('部分を 1 つ記録すると、配達が終わる前に outbound_posts に残り、送り直しにはその部分が届いた分として渡る', async () => {
    const progressSeen: { posts: readonly string[]; files: number }[] = []
    const h = harness(() => say('届け直す'), {
      deliver: (_m, progress, record) => {
        progressSeen.push(progress)
        return progressSeen.length === 1
          ? record({ kind: 'post', index: 0, platformMessageId: 'P0' }).pipe(
              Effect.andThen(Effect.fail(new Error('続きが届かない'))),
            )
          : record({ kind: 'post', index: 1, platformMessageId: 'P1' })
      },
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('届けて'))
        yield* eventually(
          'first part recorded',
          Effect.map(allOutboundPosts, (rows) => rows.length === 1),
        )
        expect((yield* allOutbound)[0]?.state).not.toBe('delivered')
        yield* deliveredRows(1)
        expect((yield* allOutboundPosts).map((r) => r.platformMessageId)).toEqual(['P0', 'P1'])
      }),
    )
    expect(progressSeen).toEqual([
      { posts: [], files: 0 },
      { posts: ['P0'], files: 0 },
    ])
  })

  test('配達に失敗した後に pending へ戻せなくても、戻せるようになったら配達し直される', async () => {
    let attempts = 0
    const succeeded: string[] = []
    const h = harness(() => say('戻してから届く'), {
      deliver: (m) =>
        Effect.suspend(() => {
          attempts++
          if (attempts === 1) return Effect.fail(new Error('チャンネルが落ちている'))
          succeeded.push(m.body)
          return Effect.void
        }),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TRIGGER reject_release BEFORE UPDATE OF state ON outbound_messages WHEN OLD.state = 'sending' AND NEW.state = 'pending' BEGIN SELECT RAISE(ABORT, 'release failed'); END`
        yield* runtime.receive(inbound('届けて'))
        yield* eventually(
          'first attempt failed',
          Effect.sync(() => attempts === 1),
        )
        yield* Effect.sleep('200 millis')
        yield* sql`DROP TRIGGER reject_release`
        yield* deliveredRows(1)
      }),
    )
    expect(succeeded).toEqual(['戻してから届く'])
  })

  test('配達の後に delivered を書けなくても、配達し直さず、書けるようになったら delivered になる', async () => {
    const h = harness(() => say('一度だけ届く'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TRIGGER reject_delivered BEFORE UPDATE OF state ON outbound_messages WHEN NEW.state = 'delivered' BEGIN SELECT RAISE(ABORT, 'delivered write failed'); END`
        yield* runtime.receive(inbound('届けて'))
        yield* eventually(
          'channel received',
          Effect.sync(() => h.delivered.length === 1),
        )
        yield* Effect.sleep('200 millis')
        yield* sql`DROP TRIGGER reject_delivered`
        yield* deliveredRows(1)
      }),
    )
    expect(h.delivered.map((m) => m.body)).toEqual(['一度だけ届く'])
  })

  describe('送るツール', () => {
    test('progress を 1 回、最後の文は final を 1 回だけ書いて配達する', async () => {
      const h = harness(() => ({
        first: { steps: [send('途中経過'), { kind: 'say', text: '最後の文' }] },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('やって'))
          yield* deliveredRows(2)
          expect((yield* allOutbound).map((r) => r.kind)).toEqual(['progress', 'final'])
        }),
      )
      expect(h.delivered.map((m) => [m.kind, m.body])).toEqual([
        ['progress', '途中経過'],
        ['final', '最後の文'],
      ])
    })

    test('progress はターンごとに 20 件までで、21 件目からは保存も配達もされず、ツールがエラーを返す', async () => {
      const h = harness(() => ({
        first: {
          steps: [
            ...Array.from({ length: 22 }, (_, i) => send(`経過${i + 1}`)),
            { kind: 'say', text: '最後の文' },
          ],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('たくさん送る'))
          yield* deliveredRows(21)
          yield* Effect.sleep('100 millis')
          const kinds = (yield* allOutbound).map((r) => r.kind)
          expect(kinds.filter((k) => k === 'progress')).toHaveLength(20)
          expect(kinds.filter((k) => k === 'final')).toHaveLength(1)
          expect(yield* toolResultErrors(h)).toHaveLength(2)
        }),
      )
      expect(h.delivered.filter((m) => m.kind === 'progress').at(-1)?.body).toBe('経過20')
    })

    test('並んだ send_message でも、progress は 20 件を超えない', async () => {
      const h = harness(() => ({
        first: {
          steps: [
            { kind: 'parallel', tools: Array.from({ length: 30 }, (_, i) => send(`並び${i}`)) },
            { kind: 'say', text: '最後の文' },
          ],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('並べて送る'))
          yield* deliveredRows(21)
          yield* Effect.sleep('100 millis')
          expect((yield* allOutbound).filter((r) => r.kind === 'progress')).toHaveLength(20)
          expect(yield* toolResultErrors(h)).toHaveLength(10)
        }),
      )
    })

    test('同じツール呼び出しの id で 2 度呼ばれても、progress は 1 つ', async () => {
      const h = harness(() => ({
        first: {
          steps: [
            send('途中経過', { id: 'toolu_dup' }),
            send('途中経過', { id: 'toolu_dup' }),
            { kind: 'say', text: '最後の文' },
          ],
        },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('二度呼ぶ'))
          yield* deliveredRows(2)
          yield* Effect.sleep('100 millis')
          expect((yield* allOutbound).map((r) => r.kind)).toEqual(['progress', 'final'])
        }),
      )
      expect(h.delivered.map((m) => m.kind)).toEqual(['progress', 'final'])
    })

    test('_meta に id が無ければツールのエラーになり、送信は書かれない', async () => {
      const h = harness(() => ({
        first: { steps: [send('届かない', { dropMeta: true }), { kind: 'say', text: '最後の文' }] },
      }))
      await run(
        h,
        Effect.gen(function* () {
          const runtime = yield* Runtime
          yield* runtime.receive(inbound('メタ無し'))
          yield* deliveredRows(1)
          expect((yield* allOutbound).map((r) => r.kind)).toEqual(['final'])
          expect(yield* toolResultErrors(h)).toHaveLength(1)
        }),
      )
    })
  })
})
