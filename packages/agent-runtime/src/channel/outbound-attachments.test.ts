import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Effect } from 'effect'
import { z } from 'zod'

import { maxAttachmentBytes } from '../attachments.ts'
import { Runtime } from '../runtime.ts'
import { ensureParent, insertOutbound, insertSession } from '../store.ts'
import type { Script, Step } from '../testing/fake-cli.ts'
import {
  type Harness,
  allOutbound,
  allSessions,
  deliveredRows,
  disposeSandboxes,
  eventually,
  harness,
  deliverAndRecord,
  inbound,
  onSharedDb,
  run,
  timelineDm,
  say,
  toolResults,
  turnsEnded,
} from '../testing/harness.ts'
import { outboxRoot } from './outbound-files.ts'
import { Undeliverable } from './outbound.ts'

afterEach(disposeSandboxes)

const tool = (name: string, input: Record<string, unknown>) =>
  ({ kind: 'tool', name: `mcp__kurumi__${name}`, input }) as const
const make = (path: string, content: string) =>
  ({ kind: 'tool', name: 'Write', input: {}, writes: { path, content } }) as const

/** 配達の時点で、付いたファイルの中身を読んで残す */
const readingDeliver = () => {
  const seen: { body: string; files: { name: string; type: string; content: string }[] }[] = []
  const deliver = deliverAndRecord((m) =>
    Effect.sync(() => {
      seen.push({
        body: m.body,
        files: m.attachments.map((a) => ({
          name: a.name,
          type: a.type,
          content: readFileSync(a.path, 'utf8'),
        })),
      })
      return [`${m.id}.000100`]
    }),
  )
  return { seen, deliver }
}

const outboxFolders = (h: Harness) =>
  existsSync(outboxRoot(h.agentDir)) ? readdirSync(outboxRoot(h.agentDir)) : []

/** 置き場は、届いた記録の後に消える。記録を待っただけで読むと、消える前に読む */
const outboxEmptied = (h: Harness) =>
  eventually(
    'outbox emptied',
    Effect.sync(() => outboxFolders(h).length === 0),
  )

const script = (...steps: Step[]): Script => ({
  first: { steps: [...steps] },
})

describe('送るファイル', () => {
  test('attach_file で溜めたファイルは答えに付いて届き、届いたら Host の置き場から消える', async () => {
    const { seen, deliver } = readingDeliver()
    const h = harness(
      () =>
        script(make('out.txt', 'レポート'), tool('attach_file', { path: '/work/out.txt' }), {
          kind: 'say',
          text: 'できました',
        }),
      { deliver },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('作って'))
        yield* eventually('turn completed', turnsEnded(1))
        yield* deliveredRows(1)
        yield* outboxEmptied(h)
      }),
    )
    expect(seen).toEqual([
      {
        body: 'できました',
        files: [{ name: 'out.txt', type: 'text/plain', content: 'レポート' }],
      },
    ])
    expect(outboxFolders(h)).toEqual([])
  })

  test('本文が空でも、溜めた添付があれば答えの行を作る', async () => {
    const { seen, deliver } = readingDeliver()
    const h = harness(
      () =>
        script(make('only.txt', 'x'), tool('attach_file', { path: '/work/only.txt' }), {
          kind: 'say',
          text: '',
        }),
      { deliver },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('作って'))
        yield* eventually('turn completed', turnsEnded(1))
        yield* deliveredRows(1)
      }),
    )
    expect(seen.map((m) => [m.body, m.files.map((f) => f.name)])).toEqual([['', ['only.txt']]])
  })

  test('send_message の files は途中経過に付き、答えとは別の送信メッセージとして届く', async () => {
    const { seen, deliver } = readingDeliver()
    const h = harness(
      () =>
        script(
          make('p.txt', '途中の図'),
          tool('send_message', { text: '途中です', files: ['/work/p.txt'] }),
          {
            kind: 'say',
            text: '終わり',
          },
        ),
      { deliver },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('始めて'))
        yield* eventually('turn completed', turnsEnded(1))
        yield* deliveredRows(2)
        yield* outboxEmptied(h)
      }),
    )
    expect(seen).toEqual([
      { body: '途中です', files: [{ name: 'p.txt', type: 'text/plain', content: '途中の図' }] },
      { body: '終わり', files: [] },
    ])
    expect(outboxFolders(h)).toEqual([])
  })

  test('写せないパスと上限を超えるファイルはツールの失敗で返り、何も送らず、置き場も残さない', async () => {
    const h = harness(() =>
      script(
        tool('attach_file', { path: '/work/none.txt' }),
        tool('attach_file', { path: 'relative.txt' }),
        tool('attach_file', { path: '/work/big.bin' }),
        tool('send_message', { text: '送る', files: ['/work/big.bin'] }),
        { kind: 'say', text: '添付なし' },
      ),
    )
    const work = join(h.agentDir, 'work')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'big.bin'), Buffer.alloc(maxAttachmentBytes + 1))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('試して'))
        yield* eventually('turn completed', turnsEnded(1))
        yield* deliveredRows(1)
        const [session] = yield* allSessions
        const results = yield* toolResults(h, session!.id)
        expect(results.map((r) => r.isError)).toEqual([true, true, true, true])
        expect(results[1]!.text).toContain('絶対パス')
        expect(results[2]!.text).toContain('25 MiB')
      }),
    )
    expect(h.delivered.map((m) => m.body)).toEqual(['添付なし'])
    expect(outboxFolders(h)).toEqual([])
  })

  test('見送って答えが出ないターンでは、溜めた添付を消す', async () => {
    const h = harness(() =>
      script(
        make('x.txt', 'x'),
        tool('attach_file', { path: '/work/x.txt' }),
        tool('skip_reply', {}),
        {
          kind: 'say',
          text: '理由',
        },
      ),
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('ありがとう'))
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    expect(h.delivered).toEqual([])
    expect(outboxFolders(h)).toEqual([])
  })

  test('配達を諦めた送信メッセージの添付も消える', async () => {
    const h = harness(
      () =>
        script(make('y.txt', 'y'), tool('attach_file', { path: '/work/y.txt' }), {
          kind: 'say',
          text: '届かない',
        }),
      { deliver: () => Effect.fail(new Undeliverable({ reason: 'not_in_channel' })) },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('送って'))
        yield* eventually('turn completed', turnsEnded(1))
        yield* eventually(
          'given up',
          Effect.map(allOutbound, (rows) => rows.length === 1 && rows[0]!.state === 'failed'),
        )
        yield* outboxEmptied(h)
      }),
    )
  })

  test('配達が失敗している間は置き場を持ち続け、届いたら消す', async () => {
    let failures = 1
    const { seen, deliver } = readingDeliver()
    const h = harness(
      () =>
        script(make('z.txt', 'z'), tool('attach_file', { path: '/work/z.txt' }), {
          kind: 'say',
          text: '遅れて届く',
        }),
      {
        deliver: (m, progress, record) =>
          failures-- > 0 ? Effect.fail(new Error('ratelimited')) : deliver(m, progress, record),
      },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('送って'))
        yield* eventually('turn completed', turnsEnded(1))
        yield* deliveredRows(1)
        yield* outboxEmptied(h)
      }),
    )
    expect(seen.map((m) => m.files.map((f) => f.content))).toEqual([['z']])
    expect(outboxFolders(h)).toEqual([])
  })

  test('ファイルを 1 つ送るたびに数が残り、送り直しは送り終えた数を受け取る', async () => {
    const progressSeen: number[] = []
    const h = harness(
      () =>
        script(
          make('a.txt', 'a'),
          make('b.txt', 'b'),
          tool('attach_file', { path: '/work/a.txt' }),
          tool('attach_file', { path: '/work/b.txt' }),
          { kind: 'say', text: '二つ' },
        ),
      {
        deliver: (_m, progress, record) => {
          progressSeen.push(progress.files)
          return progressSeen.length === 1
            ? record({ kind: 'file', index: 0 }).pipe(
                Effect.andThen(Effect.fail(new Error('2 つ目が届かない'))),
              )
            : record({ kind: 'file', index: 1 })
        },
      },
    )
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('送って'))
        yield* eventually('turn completed', turnsEnded(1))
        yield* eventually(
          'first file recorded',
          Effect.map(allOutbound, (rows) => rows[0]?.deliveredFiles === 1),
        )
        yield* deliveredRows(1)
        expect((yield* allOutbound)[0]?.deliveredFiles).toBe(2)
      }),
    )
    expect(progressSeen).toEqual([0, 1])
  })

  test('送ったファイルは会話履歴に名前と種類だけが残り、置き場も参照も出ない', async () => {
    const h = harness((n) =>
      n === 0
        ? script(tool('attach_file', { path: '/work/r.txt' }), {
            kind: 'say',
            text: '送りました',
          })
        : script(tool('read_conversation', { conversation: 1 }), { kind: 'say', text: '読んだ' }),
    )
    mkdirSync(join(h.agentDir, 'work'), { recursive: true })
    writeFileSync(join(h.agentDir, 'work', 'r.txt'), 'r')
    await run(
      h,
      Effect.gen(function* () {
        yield* timelineDm()
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('作って'))
        yield* eventually('first', turnsEnded(1))
        yield* deliveredRows(1)
        yield* runtime.receive(inbound('履歴を見て'))
        yield* eventually('second', turnsEnded(2))
        const [session] = yield* allSessions
        const result = (yield* toolResults(h, session!.id)).at(-1)
        const sent = z
          .array(z.object({ from: z.string(), attachments: z.unknown().optional() }))
          .parse(JSON.parse(result!.text))
          .find((entry) => entry.from === 'agent')
        expect(sent?.attachments).toEqual([{ name: 'r.txt', type: 'text/plain' }])
      }),
    )
  })

  test('起動のとき、届けるのを待つ行が参照しない置き場だけを消す', async () => {
    const { seen, deliver } = readingDeliver()
    const h = harness(() => say('はい'), { deliver })
    const outbox = outboxRoot(h.agentDir)
    mkdirSync(join(outbox, 'orphan'), { recursive: true })
    writeFileSync(join(outbox, 'orphan', 'old.txt'), 'orphan')
    mkdirSync(join(outbox, 'pending'), { recursive: true })
    writeFileSync(join(outbox, 'pending', 'wait.txt'), '待っていた')
    await onSharedDb(h, (boot, db) =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const conversation = yield* ensureParent({
            channel: 'chat',
            agent: 'test-agent',
            room: 'c1',
            kind: 'dm',
            name: '利用者',
          })
          yield* insertSession({ id: 's1', conversationId: conversation.id, status: 'active' })
          yield* insertOutbound({
            sessionId: 's1',
            turnId: null,
            kind: 'progress',
            body: '前の Host の送信',
            idempotencyKey: 'progress:old',
            attachments: [{ name: 'wait.txt', type: 'text/plain', staged: 'pending/wait.txt' }],
          })
        }).pipe(Effect.provide(db))
        yield* boot(Effect.andThen(deliveredRows(1), outboxEmptied(h)))
      }),
    )
    expect(seen).toEqual([
      {
        body: '前の Host の送信',
        files: [{ name: 'wait.txt', type: 'text/plain', content: '待っていた' }],
      },
    ])
    expect(outboxFolders(h)).toEqual([])
  })
})
