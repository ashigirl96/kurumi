import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'
import { Effect, Layer, Semaphore } from 'effect'
import { type SqlClient, Statement } from 'effect/sql'
import { z } from 'zod'

import type { Deliver, OutboundToDeliver } from '../channel/outbound.ts'
import type { ChannelPort } from '../channel/port.ts'
import { placeOf } from '../conversation-place.ts'
import { type SessionKey, agentConfigDir, attachmentsRoot, sessionPaths } from '../paths.ts'
import {
  type AgentConfig,
  type InboundInput,
  Runtime,
  type RuntimeConfig,
  type TurnGrant,
} from '../runtime.ts'
import type { TurnSandbox } from '../sandbox/agent-sandbox.ts'
import type { ScheduleCard } from '../schedule/card.ts'
import {
  controlRequests,
  conversations,
  inboundMessages,
  outboundMessages,
  outboundPosts,
  sessions,
  toolCalls,
  turns,
} from '../schema.ts'
import {
  AgentRuntimeDb,
  ensureParent,
  findSession,
  findThread,
  setStyle,
  storeInbound,
} from '../store.ts'
import { addControlRequest } from '../turn/control-store.ts'
import { inheritedHeading } from '../turn/turn.ts'
import { testDbLayer } from './db.ts'
import type { Script } from './fake-cli.ts'
import { type FakeSandbox, fakeSandbox } from './fake-sandbox.ts'

const sandboxes: { sandbox: FakeSandbox; agentsDir: string }[] = []

export const disposeSandboxes = async () => {
  for (const { sandbox, agentsDir } of sandboxes.splice(0)) {
    for (const spawned of sandbox.spawns) await Effect.runPromise(sandbox.dispose(spawned.turn))
    rmSync(sandbox.root, { recursive: true, force: true })
    rmSync(agentsDir, { recursive: true, force: true })
  }
}

export const say = (text: string): Script => ({ first: { steps: [{ kind: 'say', text }] } })

export const parked = (name = 'hold'): Script => ({
  first: {
    steps: [
      { kind: 'park', name },
      { kind: 'say', text: 'done' },
    ],
  },
})

export const doneStep = { kind: 'say', text: 'done' } as const

export const send = (text: string, extra: { id?: string; dropMeta?: boolean } = {}) =>
  ({
    kind: 'tool',
    name: 'mcp__kurumi__send_message',
    input: { text },
    ...extra,
  }) as const

export type Harness = ReturnType<typeof harness>

/** 返事・途中経過・知らせ。カードは返事だけが持つ */
type Delivered = Exclude<OutboundToDeliver, { kind: 'schedule' | 'schedule-refresh' }> & {
  readonly cards: readonly ScheduleCard[]
}

/** 返した ts を、部分の順に 1 つずつ記録して届いたことにする配達 */
export const deliverAndRecord =
  (post: (message: OutboundToDeliver) => Effect.Effect<readonly string[], unknown>): Deliver =>
  (message, _progress, record) =>
    post(message).pipe(
      Effect.flatMap((posts) =>
        Effect.forEach(
          posts,
          (platformMessageId, index) => record({ kind: 'post', index, platformMessageId }),
          { discard: true },
        ),
      ),
    )

export const harness = (
  scriptFor: (n: number) => Script,
  overrides: Partial<RuntimeConfig> & {
    deliver?: ChannelPort['deliver']
    indicator?: ChannelPort['indicator']
    fetchAttachment?: ChannelPort['fetchAttachment']
    readMessageLink?: ChannelPort['readMessageLink']
    register?: (grant: TurnGrant) => Effect.Effect<void>
    agentName?: string
    agent?: Partial<AgentConfig>
  } = {},
) => {
  const sandbox = fakeSandbox(scriptFor)
  const agentsDir = mkdtempSync(join(tmpdir(), 'kurumi-runtime-'))
  sandboxes.push({ sandbox, agentsDir })
  const delivered: Delivered[] = []
  const cards: Extract<OutboundToDeliver, { kind: 'schedule' }>[] = []
  const refreshes: Extract<OutboundToDeliver, { kind: 'schedule-refresh' }>[] = []
  const {
    deliver,
    indicator,
    fetchAttachment,
    readMessageLink,
    register,
    agentName = 'test-agent',
    agent,
    ...rest
  } = overrides
  const port: ChannelPort = {
    deliver:
      deliver ??
      deliverAndRecord((m) =>
        Effect.sync(() => {
          if (m.kind === 'schedule') cards.push(m)
          else if (m.kind === 'schedule-refresh') {
            refreshes.push(m)
            return []
          } else delivered.push({ cards: [], ...m })
          // 本物の配達と同じく、投稿ごとに違う ts を返す。
          return [`${m.id}.000100`]
        }),
      ),
    ...(indicator && { indicator }),
    ...(fetchAttachment && { fetchAttachment }),
    ...(readMessageLink && { readMessageLink }),
  }
  const agentNamed = (name: string, settings: Partial<AgentConfig> = {}): AgentConfig => {
    mkdirSync(agentConfigDir(join(agentsDir, name)), { recursive: true })
    return {
      dir: join(agentsDir, name),
      git: { name: `Agent ${name}`, email: `${name}@example.com` },
      channels: { chat: port },
      ...settings,
    }
  }
  const gateway = {
    registered: [] as TurnGrant[],
    revoked: [] as string[],
    order: [] as string[],
  }
  const baseDispose: (turn: TurnSandbox) => ReturnType<typeof sandbox.dispose> =
    sandbox.dispose.bind(sandbox)
  ;(sandbox as { dispose: typeof baseDispose }).dispose = (turn) =>
    Effect.sync(() => void gateway.order.push('dispose')).pipe(Effect.andThen(baseDispose(turn)))
  const config: RuntimeConfig = {
    agents: {
      [agentName]: agentNamed(agentName, agent),
      a: agentNamed('a', { model: 'model-a' }),
      b: agentNamed('b', { model: 'model-b' }),
    },
    sandbox,
    credentialGateway: {
      register: (grant) =>
        Effect.sync(() => void gateway.registered.push(grant)).pipe(
          Effect.andThen(register?.(grant) ?? Effect.void),
        ),
      revoke: (token) =>
        Effect.sync(() => void (gateway.revoked.push(token), gateway.order.push('revoke'))),
    },
    requestInterval: '20 millis',
    checkSlots: Semaphore.makeUnsafe(2),
    ...rest,
  }
  return {
    sandbox,
    delivered,
    cards,
    refreshes,
    gateway,
    config,
    agentDir: config.agents[agentName]!.dir,
  }
}

export const timelineDm = (room = 'c1', agent = 'test-agent') =>
  setStyle({ channel: 'chat', agent, room }, 'timeline', 'dm')

export const run = <A, E>(
  h: Harness,
  body: Effect.Effect<A, E, Runtime | AgentRuntimeDb | SqlClient.SqlClient>,
  transformer?: Statement.Transformer,
) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(Runtime.layer(h.config).pipe(Layer.provideMerge(testDbLayer))),
      Effect.provideService(Statement.CurrentTransformer, transformer),
    ),
  )

/** 合う SQL 文を、`arm` の後の 1 度だけ、`resume` まで止める。止める間に、Runtime の別の処理を重ねるため */
export const pauseStatement = (matches: (sql: string) => boolean) => {
  const reached = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  let armed = false
  const transformer: Statement.Transformer = (statement) => {
    if (!armed || !matches(statement.compile()[0])) return Effect.succeed(statement)
    armed = false
    reached.resolve()
    return Effect.promise(() => resumed.promise).pipe(Effect.as(statement))
  }
  return {
    transformer,
    arm: () => void (armed = true),
    reached: reached.promise,
    resume: () => resumed.resolve(),
  }
}

let sequence = 0
export const inbound = (body: string, overrides: Partial<InboundInput> = {}): InboundInput => ({
  channel: 'chat',
  room: 'c1',
  agent: 'test-agent',
  platformMessageId: `m${++sequence}`,
  sender: 'user',
  senderName: '利用者',
  fromUser: true,
  conversationKind: 'dm',
  conversationName: '利用者',
  mentioned: false,
  body,
  receivedAt: new Date(),
  ...overrides,
})

export const eventually = (what: string, check: Effect.Effect<boolean, unknown, AgentRuntimeDb>) =>
  Effect.gen(function* () {
    for (let i = 0; i < 400; i++) {
      if (yield* check) return
      yield* Effect.sleep('10 millis')
    }
    yield* Effect.die(new Error(`timed out: ${what}`))
  })

const handled = (id: number) =>
  Effect.gen(function* () {
    const db = yield* AgentRuntimeDb
    const [row] = yield* db.select().from(controlRequests).where(eq(controlRequests.id, id))
    return row?.handledAt != null
  })

const requestOn = (kind: 'stop' | 'reset', overrides: Partial<InboundInput>) =>
  Effect.gen(function* () {
    const key = inbound('', overrides)
    const conversation = yield* findThread(key, placeOf(key.threadRoot ?? ''))
    if (!conversation) {
      yield* Effect.die(new Error(`no conversation for ${key.room}`))
      return
    }
    const session = yield* findSession(conversation.id)
    const request = yield* addControlRequest({
      kind,
      agent: conversation.agent,
      conversationId: conversation.id,
      sessionId: session?.id ?? null,
    })
    yield* eventually(`${kind} handled`, handled(request.id))
  })

/** 管理の CLI の `conversation stop` と同じ要求を書き、Host が処理し終えるまで待つ。会話は、受信の既定値（と上書き）で指す */
export const stopConversation = (overrides: Partial<InboundInput> = {}) =>
  requestOn('stop', overrides)

export const resetConversation = (overrides: Partial<InboundInput> = {}) =>
  requestOn('reset', overrides)

export const stopAgent = (agent: string) =>
  Effect.gen(function* () {
    const request = yield* addControlRequest({ kind: 'stop', agent })
    yield* eventually('stop handled', handled(request.id))
  })

export const allTurns = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(turns)
})

export const allInbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(inboundMessages)
})

export const pathsOf = (h: Harness, session: SessionKey) => {
  const attachmentsDir = join(attachmentsRoot(h.agentDir), 'direct')
  mkdirSync(attachmentsDir, { recursive: true })
  return {
    ...sessionPaths(h.agentDir, session),
    agentConfigDir: agentConfigDir(h.agentDir),
    attachmentsDir,
  }
}

export const allConversations = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(conversations)
})

/** Session に、その会話の Agent と部屋を添える */
export const allSessions = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  const owners = new Map((yield* db.select().from(conversations)).map((c) => [c.id, c]))
  return (yield* db.select().from(sessions)).map((s) => ({
    ...s,
    agent: owners.get(s.conversationId)!.agent,
    room: owners.get(s.conversationId)!.room,
    threadRoot: owners.get(s.conversationId)!.threadRoot,
  }))
})

const TranscriptRow = z.object({
  message: z
    .object({
      content: z.union([
        z.string(),
        z.array(
          z.object({
            type: z.string(),
            is_error: z.boolean().optional(),
            content: z.array(z.object({ text: z.string() })).optional(),
          }),
        ),
      ]),
    })
    .optional(),
})

export const toolResults = (h: Harness, sessionId: string) =>
  Effect.map(allSessions, (all) => {
    const { configDir } = pathsOf(
      h,
      all.find((s) => s.id === sessionId)!,
    )
    return readdirSync(join(configDir, 'projects'), { recursive: true })
      .filter((f) => String(f).endsWith('.jsonl'))
      .flatMap((f) =>
        readFileSync(join(configDir, 'projects', String(f)), 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .flatMap((line) => {
            const content = TranscriptRow.parse(JSON.parse(line)).message?.content
            return typeof content === 'string' ? [] : (content ?? [])
          }),
      )
      .filter((part) => part.type === 'tool_result')
      .map((part) => ({
        isError: part.is_error === true,
        text: (part.content ?? []).map((c) => c.text).join(''),
      }))
  })

export const toolResultErrors = (h: Harness) =>
  Effect.map(allSessions, ([session]) => {
    const { configDir } = pathsOf(h, session!)
    return readdirSync(join(configDir, 'projects'), { recursive: true })
      .filter((f) => String(f).endsWith('.jsonl'))
      .flatMap((f) =>
        readFileSync(join(configDir, 'projects', String(f)), 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line): unknown => JSON.parse(line)),
      )
      .filter((row) => JSON.stringify(row).includes('"is_error":true'))
  })

/** 起動前の DB に、Runtime が受け取ったときと同じ行を入れる */
export const seedInbound = (message: InboundInput) =>
  Effect.gen(function* () {
    const conversation = yield* ensureParent({
      channel: message.channel,
      agent: message.agent,
      room: message.room,
      kind: message.conversationKind,
      name: message.conversationName,
    })
    return yield* storeInbound({
      conversationId: conversation.id,
      platformMessageId: message.platformMessageId,
      sender: message.sender,
      senderName: message.senderName,
      fromUser: message.fromUser,
      mentioned: message.mentioned,
      body: message.body,
      receivedAt: message.receivedAt,
    })
  })

export const allOutboundPosts = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(outboundPosts)
})

export const allOutbound = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(outboundMessages)
})

export const deliveredRows = (count: number) =>
  eventually(
    'delivered',
    Effect.map(
      allOutbound,
      (rows) => rows.length === count && rows.every((r) => r.state === 'delivered'),
    ),
  )

export const allToolCalls = Effect.gen(function* () {
  const db = yield* AgentRuntimeDb
  return yield* db.select().from(toolCalls)
})

export const turnEnded = (state: 'interrupted' | 'completed') =>
  Effect.map(allTurns, (rows) => rows.length === 1 && rows[0]?.state === state)

/** 利用者の受信を受けたターンが `count` 個で、すべて完了している。整理のターンは数えない */
export const turnsEnded = (count: number) =>
  Effect.map(allTurns, (all) => {
    const rows = all.filter((t) => t.maintenance === null)
    return rows.length === count && rows.every((t) => t.state === 'completed')
  })

export const onSharedDb = <A, E>(
  h: Harness,
  body: (
    boot: <A2, E2>(
      effect: Effect.Effect<A2, E2, Runtime | AgentRuntimeDb | SqlClient.SqlClient>,
    ) => Effect.Effect<A2, E2>,
    db: Layer.Layer<AgentRuntimeDb | SqlClient.SqlClient>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const db = Layer.succeedContext(yield* Layer.build(testDbLayer))
        return yield* body(
          (effect) =>
            effect.pipe(Effect.provide(Runtime.layer(h.config).pipe(Layer.provideMerge(db)))),
          db,
        )
      }),
    ),
  )

const UserLine = z.object({ type: z.literal('user'), message: z.object({ content: z.string() }) })

/** `n` 番目に起きた CLI が受け取った最初の入力の本文 */
export const firstPrompt = (h: Harness, n: number) =>
  h.sandbox.received(n).flatMap((line) => {
    const parsed = UserLine.safeParse(line)
    return parsed.success ? [parsed.data.message.content] : []
  })[0] ?? ''

/** 入力で引き継いだ本流の発言。前置きの次の行の JSON */
export const inherited = (
  prompt: string,
): { text: string; sender: { allowed: boolean } | null }[] => {
  const lines = prompt.split('\n')
  const at = lines.findIndex((l) => l.startsWith(inheritedHeading))
  return at === -1 ? [] : JSON.parse(lines[at + 1]!)
}
