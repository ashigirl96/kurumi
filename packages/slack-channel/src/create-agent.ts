import type { Effect } from 'effect'
import { z } from 'zod'

import type { InteractReply } from './approval.ts'

/** manifest のグローバルショートカットの `callback_id` と、モーダルの `callback_id` */
export const createAgentId = 'create_agent'
export const nameBlock = 'agent_name'
export const fromBlock = 'agent_from'

/** ショートカットの押下。`user` は押した人 */
export type CreateAgentOpen = {
  readonly kind: 'create-agent-open'
  readonly user: string
  readonly triggerId: string
}

/** モーダルの確定。値は Slack から来た文字列のままで、Host が確かめて要求に直す */
export type CreateAgentSubmit = {
  readonly kind: 'create-agent-submit'
  readonly user: string
  readonly name: string
  readonly from: string
}

/** Host が持つ、Agent を作る側。`via` は、操作を受けた bot の Agent */
export type CreateAgentPort = {
  readonly open: (press: CreateAgentOpen, via: string) => Effect.Effect<void>
  readonly submit: (submit: CreateAgentSubmit, via: string) => Effect.Effect<InteractReply>
}

const Shortcut = z.object({
  type: z.literal('shortcut'),
  callback_id: z.literal(createAgentId),
  user: z.object({ id: z.string() }),
  trigger_id: z.string(),
})

const Submit = z.object({
  type: z.literal('view_submission'),
  user: z.object({ id: z.string() }),
  view: z.object({
    callback_id: z.literal(createAgentId),
    state: z.object({
      values: z.record(
        z.string(),
        z.record(
          z.string(),
          z.looseObject({
            value: z.string().nullish(),
            selected_option: z.object({ value: z.string() }).nullish(),
          }),
        ),
      ),
    }),
  }),
})

/** `interactive` の封筒の中身。Agent を作るショートカットとモーダル以外は読まない */
export const toCreateAgent = (
  payload: unknown,
): CreateAgentOpen | CreateAgentSubmit | undefined => {
  const pressed = Shortcut.safeParse(payload)
  if (pressed.success)
    return {
      kind: 'create-agent-open',
      user: pressed.data.user.id,
      triggerId: pressed.data.trigger_id,
    }
  const submitted = Submit.safeParse(payload)
  if (!submitted.success) return undefined
  const { user, view } = submitted.data
  return {
    kind: 'create-agent-submit',
    user: user.id,
    name: (view.state.values[nameBlock]?.[nameBlock]?.value ?? '').trim(),
    from: view.state.values[fromBlock]?.[fromBlock]?.selected_option?.value ?? '',
  }
}

const plainText = (text: string) => ({ type: 'plain_text', text, emoji: false })

const option = (name: string) => ({ text: plainText(name), value: name })

// Slack の選択肢は 100 個まで。
const maxOptions = 100

/** 名前と、写し元の Agent（既定は `initial`）を尋ねる */
export const createAgentView = (agents: readonly string[], initial: string) => ({
  type: 'modal',
  callback_id: createAgentId,
  title: plainText('Agent を作る'),
  submit: plainText('作る'),
  close: plainText('やめる'),
  blocks: [
    {
      type: 'input',
      block_id: nameBlock,
      label: plainText('名前'),
      hint: plainText('小文字・数字・単一のハイフン（例: work）'),
      element: { type: 'plain_text_input', action_id: nameBlock, max_length: 30 },
    },
    {
      type: 'input',
      block_id: fromBlock,
      label: plainText('写し元の Agent'),
      hint: plainText('モデル・git の名前とメール・モデルの Assignment を写します。'),
      element: {
        type: 'static_select',
        action_id: fromBlock,
        initial_option: option(initial),
        options: [initial, ...agents.filter((a) => a !== initial)].slice(0, maxOptions).map(option),
      },
    },
  ],
})

/** 押した人にだけ見える、送れない案内のモーダル */
export const noticeView = (text: string) => ({
  type: 'modal',
  title: plainText('Agent を作る'),
  close: plainText('閉じる'),
  blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
})
