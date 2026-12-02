import type { TurnOrigin } from '@kurumi/agent-runtime/turn-origin'
import type { ApprovalView } from '@kurumi/credential-gateway/approvals'
import type { ApprovalResult, PendingApproval } from '@kurumi/credential-gateway/request'
import { Deferred, Effect, Option } from 'effect'
import { z } from 'zod'

import { type Token, callSlack, defaultApiBase } from './deliver.ts'

export const approvalActions = {
  view: 'approval:view',
  approve: 'approval:approve',
  deny: 'approval:deny',
} as const

/** Slack の操作部品（ボタン）の押下。`channel` と `messageTs` は、押されたメッセージの場所 */
export type Interaction = {
  readonly user: string
  readonly actionId: string
  readonly value: string
  readonly channel: string
  readonly messageTs: string
  readonly triggerId: string
}

const BlockActions = z.object({
  type: z.literal('block_actions'),
  user: z.object({ id: z.string() }),
  trigger_id: z.string(),
  container: z.object({ channel_id: z.string(), message_ts: z.string() }),
  actions: z.array(z.object({ action_id: z.string(), value: z.string().optional() })).min(1),
})

/** `interactive` の封筒の中身。ボタン以外の操作と、メッセージの外の操作は読まない */
export const toInteraction = (payload: unknown): Interaction | undefined => {
  const parsed = BlockActions.safeParse(payload)
  if (!parsed.success) return undefined
  const { user, trigger_id, container, actions } = parsed.data
  const action = actions[0]!
  return {
    user: user.id,
    actionId: action.action_id,
    value: action.value ?? '',
    channel: container.channel_id,
    messageTs: container.message_ts,
    triggerId: trigger_id,
  }
}

const bodyPreviewChars = 20_000
const sectionChars = 2_900

/** path の区切りの間を全部 … に伏せる。段数だけが残る */
export const maskedPath = (path: string) => path.replace(/[^/]+/g, '…')

const readable = (contentType: string | null) =>
  contentType !== null &&
  /^text\/|json|xml|yaml|x-www-form-urlencoded|javascript/i.test(contentType)

const queryCount = (query: string) => new Set(new URLSearchParams(query).keys()).size

const maxShown = 64

/** Agent や Connector が決められる値。改行や空白の連なりを 1 つの空白にし、長さを切る */
export const plain = (value: string, max = maxShown) =>
  value
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim()
    .slice(0, max)

/** mrkdwn の文に埋める値。書式と参照を作る記号を除く */
const inline = (value: string) =>
  plain(value)
    .replace(/[`*_~]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

const plainText = (text: string) => ({ type: 'plain_text', text, emoji: false })

const kindOf = (request: PendingApproval['request']) =>
  (request.headers.get('content-type') ?? 'なし').split(';')[0]!.trim()

const sizeOf = (request: PendingApproval['request']) =>
  request.body instanceof Uint8Array ? request.body.length : 0

const headerNames = (request: PendingApproval['request']) =>
  [...request.headers.keys()].toSorted().join(', ') || 'なし'

/** 履歴に残るメッセージには、path の区切りと、本文、クエリの値を出さない */
export const summaryBlocks = (p: PendingApproval, origin: TurnOrigin | undefined) => {
  const { request } = p
  const where = origin
    ? `${origin.kind === 'dm' ? 'DM' : `<#${origin.room}>`}${origin.threadRoot ? ' のスレッド' : ''}`
    : '会話なし'
  const who = origin?.requester ? `<@${origin.requester.id}>` : '不明'
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `:lock: *承認依頼*\nAgent \`${inline(p.turn.agent)}\` が Connection \`${inline(p.connection.name)}\`（${inline(p.connection.service)}）へ要求を送ろうとしています。`,
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: [
          `*経路* ${p.route}　*宛先* \`${request.destination.host}:${request.destination.port}\``,
          `*method* \`${request.method}\`　*path* \`${maskedPath(request.path)}\`　*クエリ* ${queryCount(request.query)} 個`,
          `*大きさ* ${sizeOf(request)} bytes`,
          ...(request.mcp
            ? [
                `*MCP* \`${request.mcp.method}\`${request.mcp.tool === undefined ? '' : `　*道具* \`${request.mcp.tool}\``}${request.mcp.changed ? '　:warning: 確かめた後に定義が変わっている' : ''}`,
              ]
            : []),
          `*会話* ${where}　*依頼した人* ${who}`,
        ].join('\n'),
      },
    },
    // Agent が決められる値は、書式を持たない plain_text で出し、Host が確かめた欄に見せかけられないようにする
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '*Agent が決めた値（確かめていない）*' },
    },
    {
      type: 'section',
      fields: [
        plainText(`種類: ${plain(kindOf(request))}`),
        plainText(`ヘッダー（名前だけ）: ${plain(headerNames(request), 128)}`),
      ],
    },
    ...(p.labels
      ? [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: '*Connector の申告（確かめていない）*' },
          },
          {
            type: 'section',
            text: plainText(`${plain(p.labels.connector)} / ${plain(p.labels.action)}`),
          },
        ]
      : []),
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: approvalActions.view,
          text: { type: 'plain_text', text: '全体を見る' },
          value: p.id,
        },
        {
          type: 'button',
          action_id: approvalActions.approve,
          style: 'primary',
          text: { type: 'plain_text', text: '今回だけ許す' },
          value: p.id,
        },
        {
          type: 'button',
          action_id: approvalActions.deny,
          style: 'danger',
          text: { type: 'plain_text', text: '断る' },
          value: p.id,
        },
      ],
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `見えていない部分（path の中身、クエリの値、本文）があります。許すと、それを含む要求の全体が 1 回だけ送られます。期限 <!date^${Math.floor(p.expiresAt.getTime() / 1000)}^{time}|${p.expiresAt.toISOString()}>`,
        },
      ],
    },
  ]
}

const resultText = (p: PendingApproval, r: ApprovalResult) => {
  const what = `\`${p.request.method}\` \`${p.request.destination.host}\`（Connection \`${inline(p.connection.name)}\`）`
  if (r.answer === 'approved') return `:white_check_mark: <@${r.by}> が今回だけ許しました。${what}`
  if (r.answer === 'denied') return `:no_entry: <@${r.by}> が断りました。${what}`
  return r.why === 'timeout'
    ? `:hourglass: 答えが無いまま期限が切れたので、断りました。${what}`
    : `:stop_button: Turn が終わったので、断りました。${what}`
}

const escaped = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    // すべての逆引用符の後ろに幅の無い空白を入れ、何個続けても ``` を作れないようにする（コードの囲みの外に偽の文を作らせない）
    .replaceAll('`', '`\u200b')

/** 逃がした後で分ける。Slack の 1 つの文は 3000 字まで */
const codeBlocks = (text: string) => {
  const safe = escaped(text)
  return Array.from({ length: Math.max(1, Math.ceil(safe.length / sectionChars)) }, (_, i) => ({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `\`\`\`${safe.slice(i * sectionChars, (i + 1) * sectionChars)}\`\`\``,
    },
  }))
}

/** `views.open` のモーダル。履歴に投稿されないので、path・クエリ・本文をそのまま見せる */
export const detailView = (p: PendingApproval) => {
  const { request } = p
  const bytes = sizeOf(request)
  let preview: string | undefined
  if (
    request.body instanceof Uint8Array &&
    request.body.length > 0 &&
    readable(request.headers.get('content-type'))
  ) {
    try {
      preview = new TextDecoder('utf-8', { fatal: true }).decode(request.body)
    } catch {
      preview = undefined
    }
  }
  const shown = preview?.slice(0, bodyPreviewChars)
  const hidden = bytes > 0 && (shown === undefined || shown.length < (preview?.length ?? 0))
  return {
    type: 'modal',
    title: { type: 'plain_text', text: '承認依頼の全体' },
    close: { type: 'plain_text', text: '閉じる' },
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*${request.method}* \`${request.destination.host}:${request.destination.port}\`\n*path と クエリ*`,
        },
      },
      ...codeBlocks(`${request.path}${request.query}`),
      {
        type: 'section',
        text: { type: 'mrkdwn', text: '*ヘッダー（名前だけ。Agent が決めた値）*' },
      },
      { type: 'section', text: plainText(plain(headerNames(request), 256)) },
      ...(shown === undefined || shown === ''
        ? []
        : [{ type: 'section', text: { type: 'mrkdwn', text: '*本文*' } }, ...codeBlocks(shown)]),
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: hidden
              ? `本文 ${bytes} bytes、sha256 ${p.bodySha256?.slice(0, 12) ?? '-'}。この画面に出していない部分を含めて承認します。`
              : `本文 ${bytes} bytes。この画面で全部です。`,
          },
        ],
      },
    ],
  }
}

const present = <A>(value: A | undefined, what: string): Effect.Effect<A, Error> =>
  value === undefined ? Effect.fail(new Error(what)) : Effect.succeed(value)

export type SlackApprovalOptions = {
  readonly apiBase?: string
  /** Instance の利用者。承認の依頼は、この人と app の DM に出す */
  readonly userId: string
  readonly botToken: (agent: string) => Token | undefined
  readonly origin: (
    turnId: PendingApproval['turn']['turnId'],
  ) => Effect.Effect<TurnOrigin | undefined, unknown>
  readonly answer: (id: string, answer: 'approved' | 'denied', by: string) => Effect.Effect<boolean>
  readonly log: (entry: { readonly event: string; readonly detail?: string }) => void
}

type Shown = {
  readonly pending: PendingApproval
  readonly token: Token
  readonly dm: { readonly channel: string; readonly ts: string }
  /** 承認を待っていることだけを出した、元の会話の発言 */
  notice: { readonly channel: string; readonly ts: string } | undefined
}

export const makeSlackApprovals = (options: SlackApprovalOptions) => {
  const apiBase = options.apiBase ?? defaultApiBase
  const call = (token: Token, method: string, body: Record<string, unknown>) =>
    Effect.flatMap(token, (t) => callSlack(apiBase, method, t, body))
  // 押下は、DM の投稿の返事を Host が読み終える前に着くことがある。登録は投稿の前に作り、中身は返事の後に入れる
  const shown = new Map<string, Deferred.Deferred<Shown>>()
  const noteFailure = (what: string) => (e: Error) =>
    Effect.sync(() => options.log({ event: 'approval-failed', detail: `${what}: ${e.message}` }))

  const view: ApprovalView = {
    show: (p) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<Shown>()
        shown.set(p.id, ready)
        const token = yield* present(
          options.botToken(p.turn.agent),
          `no Slack app for ${p.turn.agent}`,
        )
        const origin = yield* options
          .origin(p.turn.turnId)
          .pipe(Effect.catch(() => Effect.succeed(undefined)))
        const posted = yield* call(token, 'chat.postMessage', {
          channel: options.userId,
          text: `承認依頼: ${plain(p.connection.name)} への ${p.request.method}`,
          blocks: summaryBlocks(p, origin),
          unfurl_links: false,
          unfurl_media: false,
        })
        const dm = {
          channel: yield* present(posted.channel, 'slack chat.postMessage: no channel'),
          ts: yield* present(posted.ts, 'slack chat.postMessage: no ts'),
        }
        const entry: Shown = { pending: p, token, dm, notice: undefined }
        yield* Deferred.succeed(ready, entry)
        // 元の会話が利用者との DM そのものなら、同じ場所に 2 つ出さない
        if (origin && origin.channel === 'slack' && origin.room !== dm.channel)
          entry.notice = yield* call(token, 'chat.postMessage', {
            channel: origin.room,
            ...((origin.threadRoot ?? origin.anchor) !== undefined && {
              thread_ts: origin.threadRoot ?? origin.anchor,
            }),
            text: ':hourglass: 利用者の承認を待っています。',
            unfurl_links: false,
            unfurl_media: false,
          }).pipe(
            Effect.map((r) =>
              r.ts === undefined ? undefined : { channel: origin.room, ts: r.ts },
            ),
            Effect.catch((e) => noteFailure('notice')(e).pipe(Effect.as(undefined))),
          )
      }).pipe(Effect.onError(() => Effect.sync(() => void shown.delete(p.id)))),
    settle: (p, r) =>
      Effect.gen(function* () {
        const ready = shown.get(p.id)
        shown.delete(p.id)
        if (!ready || !(yield* Deferred.isDone(ready))) return
        const s = yield* Deferred.await(ready)
        const text = resultText(p, r)
        yield* call(s.token, 'chat.update', {
          channel: s.dm.channel,
          ts: s.dm.ts,
          text,
          blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
        }).pipe(Effect.catch(noteFailure('update')))
        if (s.notice)
          yield* call(s.token, 'chat.update', {
            channel: s.notice.channel,
            ts: s.notice.ts,
            text:
              r.answer === 'approved'
                ? ':white_check_mark: 利用者が許しました。'
                : r.answer === 'denied'
                  ? ':no_entry: 利用者が断りました。'
                  : ':stop_button: 答えが無いまま終わりました。',
          }).pipe(Effect.catch(noteFailure('update notice')))
      }),
  }

  /** 答えられるのは、Instance の利用者が、依頼を出した DM のメッセージで押したときだけ。違えば何もせず、依頼は待ったまま */
  const interact = (i: Interaction): Effect.Effect<void> =>
    Effect.gen(function* () {
      const ready = shown.get(i.value)
      const found = ready
        ? yield* Deferred.await(ready).pipe(Effect.timeout('3 seconds'), Effect.option)
        : Option.none()
      const s = Option.getOrUndefined(found)
      const ok =
        s !== undefined &&
        i.user === options.userId &&
        i.channel === s.dm.channel &&
        i.messageTs === s.dm.ts
      if (!ok) options.log({ event: 'approval-rejected', detail: `${i.actionId} by ${i.user}` })
      else if (i.actionId === approvalActions.view)
        yield* call(s.token, 'views.open', {
          trigger_id: i.triggerId,
          view: detailView(s.pending),
        }).pipe(Effect.catch(noteFailure('views.open')))
      else if (i.actionId === approvalActions.approve || i.actionId === approvalActions.deny)
        yield* options.answer(
          i.value,
          i.actionId === approvalActions.approve ? 'approved' : 'denied',
          i.user,
        )
    })

  return { view, interact }
}
