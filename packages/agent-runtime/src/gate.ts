import { posix } from 'node:path'

import { Deferred, Duration, Effect } from 'effect'
import { z } from 'zod'

import type { ConversationId, TurnId } from './schema.ts'
import { type AgentRuntimeDb, recordToolCall } from './store.ts'

export type ToolDecision = 'allow' | 'deny' | 'ask'

export type Policy = (call: { toolName: string; input: unknown }) => ToolDecision

export type ApprovalDecision = 'allow' | 'deny'

export type ApprovalRequest = {
  readonly id: string
  readonly channel: string
  readonly conversationId: ConversationId
  readonly room: string
  /** スレッドの会話なら根の発言の ts。依頼はそのスレッドへ出す */
  readonly threadRoot: string | undefined
  readonly sessionId: string
  readonly turnId: TurnId
  readonly toolName: string
  /** 要約だけを見せると、見えない後ろの部分を承認させられるので、切らずに渡す */
  readonly input: unknown
  readonly expiresAt: Date
}

export const forbiddenTools = [
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'RemoteTrigger',
  'PushNotification',
  'Monitor',
]

// 拒むとモデルが散文で黙ろうとして、返事が漏れる。
const alwaysAllowed = [
  'mcp__kurumi__skip_reply',
  'mcp__kurumi__record_digest',
  // 読むだけで、見える範囲は問い合わせの中で絞っている。
  'mcp__kurumi__search_conversations',
  'mcp__kurumi__read_conversation',
]

const isForbidden = (toolName: string) =>
  forbiddenTools.includes(toolName) || toolName.startsWith('Cron')

const summarize = (input: unknown) => (JSON.stringify(input) ?? '').slice(0, 300)

export type GateDeps = {
  readonly policy: Policy
  readonly onApprovalRequest: (request: ApprovalRequest) => Effect.Effect<void>
  readonly approvalTimeout: Duration.Input
  readonly approvals: Map<string, Deferred.Deferred<ApprovalDecision>>
}

export type GateTurn = {
  readonly channel: string
  readonly conversationId: ConversationId
  readonly room: string
  readonly threadRoot: string | undefined
  readonly sessionId: string
  readonly turnId: TurnId
  readonly ended: Effect.Effect<unknown>
  readonly approvalOpened: Effect.Effect<void>
  readonly approvalClosed: Effect.Effect<void, unknown, AgentRuntimeDb>
}

export type ToolCall = {
  readonly toolName: string
  readonly toolUseId: string
  readonly input: unknown
}

export const makeGate = (deps: GateDeps, turn: GateTurn) => {
  const ask = (call: ToolCall) =>
    Effect.gen(function* () {
      const id = crypto.randomUUID()
      const answer = yield* Deferred.make<ApprovalDecision>()
      deps.approvals.set(id, answer)
      yield* turn.approvalOpened
      const expire = Effect.raceFirst(Effect.sleep(deps.approvalTimeout), turn.ended).pipe(
        Effect.andThen(Deferred.succeed(answer, 'deny')),
        Effect.andThen(Deferred.await(answer)),
      )
      const notify = deps.onApprovalRequest({
        id,
        channel: turn.channel,
        conversationId: turn.conversationId,
        room: turn.room,
        threadRoot: turn.threadRoot,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        toolName: call.toolName,
        input: call.input,
        expiresAt: new Date(Date.now() + Duration.toMillis(deps.approvalTimeout)),
      })
      return yield* Effect.raceAllFirst([
        Deferred.await(answer),
        notify.pipe(Effect.andThen(Effect.never)),
        expire,
      ]).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            deps.approvals.delete(id)
            return Effect.orDie(turn.approvalClosed)
          }),
        ),
      )
    })

  return (call: ToolCall) =>
    Effect.gen(function* () {
      const decision = isForbidden(call.toolName)
        ? 'deny'
        : alwaysAllowed.includes(call.toolName)
          ? 'allow'
          : deps.policy({ toolName: call.toolName, input: call.input })
      const verdict = decision === 'ask' ? yield* ask(call) : decision
      if (verdict === 'deny') return 'deny' as const
      yield* recordToolCall({
        toolUseId: call.toolUseId,
        turnId: turn.turnId,
        toolName: call.toolName,
        inputSummary: summarize(call.input),
      })
      return 'allow' as const
    })
}

const hasParentStep = (path: string) => path.split('/').includes('..')

const MemoryPath = z.string().refine((path) => {
  const normalized = posix.normalize(path)
  return (
    !hasParentStep(path) &&
    (normalized === '/work/memory' || normalized.startsWith('/work/memory/'))
  )
})

const RelativeGlob = z.string().refine((glob) => !glob.startsWith('/') && !hasParentStep(glob))

const other = z.unknown().optional()

// Memory の統合は、控えの写しの /work/memory だけを読み書きする。知らない欄は、確かめていないパスを道具に渡しうるので断る。パスの無い Glob と Grep は作業場所の全体を見るので、パスを必ず求める。
const memoryToolInputs: Readonly<Record<string, z.ZodType>> = {
  Read: z.strictObject({ file_path: MemoryPath, offset: other, limit: other, pages: other }),
  Write: z.strictObject({ file_path: MemoryPath, content: other }),
  Edit: z.strictObject({
    file_path: MemoryPath,
    old_string: other,
    new_string: other,
    replace_all: other,
  }),
  Glob: z.strictObject({ pattern: RelativeGlob, path: MemoryPath }),
  Grep: z.strictObject({
    pattern: other,
    path: MemoryPath,
    glob: RelativeGlob.optional(),
    type: other,
    output_mode: other,
    '-i': other,
    '-n': other,
    '-A': other,
    '-B': other,
    '-C': other,
    context: other,
    head_limit: other,
    offset: other,
    multiline: other,
  }),
}

export const consolidationPolicy: Policy = ({ toolName, input }) =>
  Object.hasOwn(memoryToolInputs, toolName) && memoryToolInputs[toolName]!.safeParse(input).success
    ? 'allow'
    : 'deny'

export const memoryTools = Object.keys(memoryToolInputs)

export const maintenancePolicy: Policy = ({ toolName }) =>
  toolName === 'mcp__kurumi__record_digest' ? 'allow' : 'deny'
