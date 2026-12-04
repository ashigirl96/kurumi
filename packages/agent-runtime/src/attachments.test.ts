import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Effect } from 'effect'
import { z } from 'zod'

import { AttachmentUnavailable, type FetchAttachment } from './attachments.ts'
import { attachmentsRoot } from './paths.ts'
import { type InboundInput, Runtime } from './runtime.ts'
import { setAccess, setStyle } from './store.ts'
import {
  type Harness,
  disposeSandboxes,
  eventually,
  harness,
  inbound,
  parked,
  run,
  timelineDm,
  say,
  turnsEnded,
} from './testing/harness.ts'

afterEach(disposeSandboxes)

const UserLine = z.object({ type: z.literal('user'), message: z.object({ content: z.string() }) })
const Prompt = z.object({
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

/** CLI に届いた発言ごとの、本文と添付 */
const promptsOf = (h: Harness, n = 0) =>
  h.sandbox
    .received(n)
    .flatMap((line) => {
      const parsed = UserLine.safeParse(line)
      return parsed.success ? parsed.data.message.content.split('\n\n') : []
    })
    .filter((piece) => piece.startsWith('{'))
    .map((json) => Prompt.parse(JSON.parse(json)))

const fetcher = () => {
  const calls: string[] = []
  const fetchAttachment: FetchAttachment = (ref, dest) =>
    Effect.promise(async () => {
      calls.push(ref.ref)
      await Bun.write(dest, `中身 ${ref.ref}`)
    })
  return { calls, fetchAttachment }
}

const key = { channel: 'chat', agent: 'test-agent', room: 'C1' }
const said = (body: string, overrides: Partial<InboundInput> = {}) =>
  inbound(body, {
    room: 'C1',
    conversationKind: 'channel',
    conversationName: 'general',
    mentioned: false,
    ...overrides,
  })
const png = { name: 'a.png', type: 'image/png', ref: 'F1' }

describe('受信の添付ファイル', () => {
  test('許された人のファイルは、ターンの間だけ読めるパスで渡り、ターンが終わると消える。会話履歴には参照だけが残る', async () => {
    const files = fetcher()
    const h = harness(() => parked(), { attachments: { chat: files.fetchAttachment } })
    let seen = ''
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('これを見て', { attachments: [png] }))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        const { attachmentsDir } = h.sandbox.spawns[0]!.turn
        expect(promptsOf(h)[0]?.attachments).toEqual([
          { ...png, path: expect.stringMatching(/^\/attachments\/\d+-0\/a\.png$/) },
        ])
        const relative = promptsOf(h)[0]!.attachments![0]!.path!.replace('/attachments/', '')
        seen = readFileSync(join(attachmentsDir, relative), 'utf8')
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
        yield* eventually(
          'dir removed',
          Effect.sync(() => !existsSync(attachmentsDir)),
        )
      }),
    )
    expect(seen).toBe('中身 F1')
    expect(files.calls).toEqual(['F1'])
  })

  test('途中で押し込まれた受信のファイルも、同じターンの置き場に入る', async () => {
    const files = fetcher()
    const h = harness(() => parked(), { attachments: { chat: files.fetchAttachment } })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* timelineDm()
        yield* runtime.receive(inbound('始める'))
        yield* Effect.promise(() => h.sandbox.gate(0).reached('hold'))
        yield* runtime.receive(
          inbound('これも', { attachments: [{ name: 'b.txt', type: 'text/plain', ref: 'F2' }] }),
        )
        yield* eventually(
          'pushed',
          Effect.sync(() => promptsOf(h).length === 2),
        )
        const { attachmentsDir } = h.sandbox.spawns[0]!.turn
        const path = promptsOf(h)[1]!.attachments![0]!.path!
        expect(readFileSync(join(attachmentsDir, path.replace('/attachments/', '')), 'utf8')).toBe(
          '中身 F2',
        )
        h.sandbox.gate(0).release('hold')
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
  })

  test('許されない人のファイルと、加わる前の発言のファイルは、名前・種類・参照だけで、取り込まない', async () => {
    const files = fetcher()
    const h = harness(() => say('はい'), { attachments: { chat: files.fetchAttachment } })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(key, 'user')
        yield* setStyle(key, 'timeline')
        yield* runtime.receive(
          said('彼の資料', {
            sender: 'U2',
            senderName: 'Alice',
            fromUser: false,
            attachments: [{ name: 'theirs.pdf', type: 'application/pdf', ref: 'F9' }],
          }),
        )
        yield* runtime.receive(said('どう思う？'))
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    expect(promptsOf(h).map((p) => p.attachments)).toEqual([
      [{ name: 'theirs.pdf', type: 'application/pdf', ref: 'F9' }],
      undefined,
    ])
    expect(files.calls).toEqual([])

    const second = fetcher()
    const h2 = harness(() => say('はい'), { attachments: { chat: second.fetchAttachment } })
    await run(
      h2,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* setAccess(key, 'user')
        yield* runtime.receive(
          said('<@UBOT> 見て', {
            mentioned: true,
            threadRoot: '1.1',
            platformMessageId: '1.2',
            earlierInThread: Effect.succeed([
              {
                platformMessageId: '1.1',
                sender: 'user',
                senderName: '利用者',
                fromUser: true,
                mentioned: false,
                body: '根の発言',
                receivedAt: new Date(Date.now() - 1000),
                attachments: [{ name: 'root.png', type: 'image/png', ref: 'F8' }],
              },
            ]),
          }),
        )
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    expect(promptsOf(h2).map((p) => [p.text, p.attachments])).toEqual([
      ['根の発言', [{ name: 'root.png', type: 'image/png', ref: 'F8' }]],
      ['<@UBOT> 見て', undefined],
    ])
    expect(second.calls).toEqual([])
  })

  test('取り込めなかったファイルは、理由つきで渡り、ターンは続く', async () => {
    const h = harness(() => say('はい'), {
      attachments: {
        chat: (ref) =>
          ref.ref === 'F1'
            ? Effect.fail(new AttachmentUnavailable({ reason: '上限を超えています' }))
            : Effect.fail(new Error('boom')),
      },
    })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(
          inbound('見て', {
            attachments: [
              png,
              { name: 'b', type: 'text/plain', ref: 'F2' },
              { name: 'c', type: 'text/plain', ref: 'F3', unavailable: '外部のファイルです' },
            ],
          }),
        )
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    expect(promptsOf(h)[0]?.attachments).toEqual([
      { ...png, unavailable: '上限を超えています' },
      { name: 'b', type: 'text/plain', ref: 'F2', unavailable: '取り込みに失敗しました' },
      { name: 'c', type: 'text/plain', ref: 'F3', unavailable: '外部のファイルです' },
    ])
  })

  test('取り込み口が無いチャンネルのファイルは、取り込めない理由つきで渡る', async () => {
    const h = harness(() => say('はい'))
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(inbound('見て', { attachments: [png] }))
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    expect(promptsOf(h)[0]?.attachments?.[0]?.unavailable).toContain('取り込めません')
  })

  test('名前に区切りがあっても、パスは /attachments/<番号>/ の中に収まる', async () => {
    const files = fetcher()
    const h = harness(() => say('はい'), { attachments: { chat: files.fetchAttachment } })
    await run(
      h,
      Effect.gen(function* () {
        const runtime = yield* Runtime
        yield* runtime.receive(
          inbound('見て', {
            attachments: [
              { name: '../../etc/passwd', type: 'text/plain', ref: 'F1' },
              { name: '..', type: 'text/plain', ref: 'F2' },
            ],
          }),
        )
        yield* eventually('turn completed', turnsEnded(1))
      }),
    )
    const paths = promptsOf(h)[0]!.attachments!.map((a) => a.path)
    expect(paths).toEqual([
      expect.stringMatching(/^\/attachments\/\d+-0\/passwd$/),
      expect.stringMatching(/^\/attachments\/\d+-1\/file$/),
    ])
  })

  test('起動のとき、前の Host が残した受信の添付の置き場を消す', async () => {
    const h = harness(() => say('はい'))
    const leftover = join(attachmentsRoot(h.agentDir), '99', '1-0')
    mkdirSync(leftover, { recursive: true })
    writeFileSync(join(leftover, 'x'), 'old')
    await run(
      h,
      Effect.gen(function* () {
        yield* Runtime
      }),
    )
    expect(existsSync(attachmentsRoot(h.agentDir))).toBe(false)
  })
})
