import { posix } from 'node:path'

import { Effect } from 'effect'
import { z } from 'zod'

import type { TurnId } from './schema.ts'
import { recordToolCall } from './store.ts'

export type ToolDecision = 'allow' | 'deny'

export type Policy = (call: { toolName: string; input: unknown }) => ToolDecision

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
  // 読むだけで、見える範囲は問い合わせの中で絞っている。
  'mcp__kurumi__search_conversations',
  'mcp__kurumi__read_conversation',
]

const isForbidden = (toolName: string) =>
  forbiddenTools.includes(toolName) || toolName.startsWith('Cron')

const summarize = (input: unknown) => (JSON.stringify(input) ?? '').slice(0, 300)

export type GateDeps = {
  readonly policy: Policy
}

export type GateTurn = {
  readonly turnId: TurnId
}

export type ToolCall = {
  readonly toolName: string
  readonly toolUseId: string
  readonly input: unknown
}

export const makeGate = (deps: GateDeps, turn: GateTurn) => (call: ToolCall) =>
  Effect.gen(function* () {
    const decision = isForbidden(call.toolName)
      ? 'deny'
      : alwaysAllowed.includes(call.toolName)
        ? 'allow'
        : deps.policy({ toolName: call.toolName, input: call.input })
    if (decision === 'deny') return 'deny' as const
    yield* recordToolCall({
      toolUseId: call.toolUseId,
      turnId: turn.turnId,
      toolName: call.toolName,
      inputSummary: summarize(call.input),
    })
    return 'allow' as const
  })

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
