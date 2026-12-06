import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Effect } from 'effect'
import { z } from 'zod'

import { AttachmentUnavailable, type FetchAttachment } from '../attachments.ts'
import {
  type LinkedMessage,
  type MessageLinkRead,
  MessageUnreadable,
  type ReadMessageLink,
} from '../channel/message-link.ts'
import { Runtime } from '../runtime.ts'
import { type Access, setAccess, setStyle } from '../store.ts'
import type { Script } from '../testing/fake-cli.ts'
import {
  type Harness,
  allSessions,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  run,
  toolResults,
  turnsEnded,
} from '../testing/harness.ts'

afterEach(disposeSandboxes)

const link = 'https://kurumi-test.slack.com/archives/C9/p1700000000000100'

const reading = (then: Script['first'] = {}, input: object = {}): Script => ({
  first: {
    steps: [
      { kind: 'tool', name: 'mcp__kurumi__read_message_link', input: { link, ...input } },
      ...(then?.steps ?? []),
      { kind: 'say', text: '読んだ' },
    ],
  },
})

const posted: LinkedMessage = {
  sender: 'U2',
  senderName: 'Alice',
  postedAt: new Date('2023-11-14T22:13:20.000Z'),
  body: '図です',
  link: 'https://example.slack.com/archives/C1/p1700000000000100',
  attachments: [
    { name: 'shot.png', type: 'image/png', ref: 'F1' },
    { name: 'gone.txt', type: 'text/plain', ref: 'F404' },
  ],
}

const fetchAttachment: FetchAttachment = (ref, dest) =>
  ref.ref === 'F404'
    ? Effect.fail(new AttachmentUnavailable({ reason: '削除されたファイルです' }))
    : Effect.promise(() => Bun.write(dest, `中身 ${ref.ref}`))

const Read = z.object({
  sender: z.object({ id: z.string(), name: z.string() }),
  postedAt: z.string(),
  text: z.string(),
  attachments: z
    .array(
      z.object({
        name: z.string(),
        type: z.string(),
        ref: z.string(),
        path: z.string().optional(),
        unavailable: z.string().optional(),
      }),
    )
    .optional(),
})

const lastResult = (h: Harness, room?: string) =>
  Effect.gen(function* () {
    const session = (yield* allSessions).find((s) => room === undefined || s.room === room)!
    return (yield* toolResults(h, session.id)).at(-1)!
  })

describe('メッセージのリンクを読む道具', () => {
  test('本文・投稿した人・時刻と、添付の置き場の path を返す。読めない添付は理由付きで、置いた添付はターンが終わると消える', async () => {
    const links: string[] = []
    const h = harness(() => reading({ steps: [{ kind: 'park', name: 'hold' }] }), {
      readMessageLink: (given) =>
        Effect.sync(() => void links.push(given.link)).pipe(Effect.as([posted])),
      fetchAttachment,
    })
    let content = ''
    let attachmentsDir = ''
    let result = { isError: true, text: '' }
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound(`これを読んで ${link}`))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        attachmentsDir = h.sandbox.spawns[0]!.turn.attachmentsDir
        result = yield* lastResult(h)
        const path = Read.parse(JSON.parse(result.text)).attachments?.[0]?.path ?? ''
        content = readFileSync(join(attachmentsDir, path.replace('/attachments/', '')), 'utf8')
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        yield* eventually(
          'dir removed',
          Effect.sync(() => !existsSync(attachmentsDir)),
        )
      }),
    )
    expect(links).toEqual([link])
    expect(result.isError).toBe(false)
    expect(Read.parse(JSON.parse(result.text))).toEqual({
      sender: { id: 'U2', name: 'Alice' },
      postedAt: '2023-11-14T22:13:20.000Z',
      text: '図です',
      attachments: [
        {
          name: 'shot.png',
          type: 'image/png',
          ref: 'F1',
          path: expect.stringMatching(/^\/attachments\/[^/]+\/shot\.png$/),
        },
        {
          name: 'gone.txt',
          type: 'text/plain',
          ref: 'F404',
          unavailable: '削除されたファイルです',
        },
      ],
    })
    expect(content).toBe('中身 F1')
  })

  test('Channel が読めないと答えたら、その理由をエラーとして返す', async () => {
    const reason = 'その会話に、この Agent の bot が参加していません'
    const refusing: ReadMessageLink = () => Effect.fail(new MessageUnreadable({ reason }))
    const h = harness(() => reading(), { readMessageLink: refusing })
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* (yield* Runtime).receive(inbound('読んで'))
        yield* eventually('turn completed', turnsEnded(1))
        return yield* lastResult(h)
      }),
    )
    expect(result).toEqual({ isError: true, text: reason })
  })

  test('リンクを読む口が無い Channel では、読めないと返す', async () => {
    const h = harness(() => reading())
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* (yield* Runtime).receive(inbound('読んで'))
        yield* eventually('turn completed', turnsEnded(1))
        return yield* lastResult(h)
      }),
    )
    expect(result.isError).toBe(true)
    expect(result.text).toContain('読めません')
  })

  test('呼んだ会話の利用許可で、読める範囲を Channel に渡す。利用者のみはどの部屋も、全員は自分の部屋だけ', async () => {
    const requests: MessageLinkRead[] = []
    const h = harness(() => reading({}, { read: 'channel', limit: 7 }), {
      readMessageLink: (given) => Effect.sync(() => void requests.push(given)).pipe(Effect.as([])),
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        const rooms: [string, Access][] = [
          ['C1', 'everyone'],
          ['C2', 'user'],
          ['C3', 'user'],
        ]
        for (const [room, access] of rooms) {
          const key = { channel: 'chat', agent: 'test-agent', room }
          yield* setAccess(key, access)
          yield* setStyle(key, 'timeline')
          yield* runtime.receive(
            inbound('読んで', { room, conversationKind: 'channel', conversationName: room }),
          )
        }
        yield* eventually('turns completed', turnsEnded(3))
      }),
    )
    expect(requests.map((r) => [r.read, r.limit])).toEqual([
      ['channel', 7],
      ['channel', 7],
      ['channel', 7],
    ])
    expect(requests.map((r) => r.scope).toSorted((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { kind: 'any' },
      { kind: 'any' },
      { kind: 'own-or-public', room: 'C1' },
    ])
  })

  test('スレッドとチャンネルの読み取りは、発言ごとのリンクと添付の参照だけを返す', async () => {
    const h = harness(() => reading({}, { read: 'thread' }), {
      readMessageLink: () => Effect.succeed([{ ...posted, link }]),
      fetchAttachment,
    })
    const result = await run(
      h,
      Effect.gen(function* () {
        yield* (yield* Runtime).receive(inbound('読んで'))
        yield* eventually('turn completed', turnsEnded(1))
        return yield* lastResult(h)
      }),
    )
    expect(JSON.parse(result.text)).toEqual({
      messages: [
        {
          sender: { id: 'U2', name: 'Alice' },
          postedAt: '2023-11-14T22:13:20.000Z',
          text: '図です',
          link,
          attachments: posted.attachments,
        },
      ],
    })
  })
})
