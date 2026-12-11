import type { ImageAction } from '@kurumi/agent/image'
import type { Credential, HostPortKey } from '@kurumi/connections/model'
import type { GatewayEvent } from '@kurumi/credential-gateway/gateway'
import type { ToolCall } from '@kurumi/host-api'
import { Context, type Effect, type Scope, Schema } from 'effect'

import type { ShellGatewayEvent } from './shell-log.ts'

/** Run の準備で止まった理由。利用者に見せる文なので、そのまま Run の失敗の理由にする */
export class RunSetupError extends Error {}

/** Docker に問い合わせられず、Agent Sandbox の有無を確かめられない */
export class SandboxUnavailable extends Schema.TaggedError<SandboxUnavailable>()(
  'SandboxUnavailable',
  { cause: Schema.Defect() },
) {}

/** `id` は Message か Occurrence の id（UUID） */
export type Prompt = { readonly id: string; readonly text: string }

export type AgentReply = {
  readonly ok: boolean
  readonly error: string | undefined
  readonly text: string
  /** この返事が答えた Prompt の id */
  readonly answered: readonly string[]
}

export type RunReport =
  | { readonly _tag: 'Reply'; readonly reply: AgentReply }
  /** 前の一覧を置き換える、一覧の全体 */
  | { readonly _tag: 'ToolCalls'; readonly toolCalls: readonly ToolCall[] }
  | { readonly _tag: 'Event'; readonly event: GatewayEvent }

export type RunSetup = {
  /** Host は中身を知らない。Agent が前の会話を続けるための値 */
  readonly resume: string | undefined
  readonly credentials: ReadonlyMap<HostPortKey, Credential>
  readonly deniedHosts: ReadonlySet<string>
  readonly internalApi: { readonly url: string; readonly tag: string }
  /** Credential の表と同じ Grant の写しから作った、この Run だけの Codemode の設定（`config.json`） */
  readonly codemodeConfig: string
  /** 同じ写しから作った、この Run だけの Action の案内 */
  readonly actionGuide: string
  /** 出たら、この `credentials` で Credential Gateway を動かしてはいけない。起動の前なら起動せず、起動の後なら止める */
  readonly revoked: AbortSignal
}

type RunOutcome = {
  /** Agent が読んでいないと確かめられた、この Run の Prompt */
  readonly unread: ReadonlySet<string>
  /** `runs.last_uuid` に残す値。`undefined` は前の値のまま */
  readonly resume: string | undefined
}

export type AgentRun = {
  /** Agent が読むまで列に置く */
  readonly send: (prompt: Prompt) => void
  /** もう Prompt を渡さない。Agent は列に残った Prompt を処理しきってから終わる */
  readonly end: () => void
  /** `end` の後と、Agent が終わった後は false */
  readonly reading: () => boolean
  /** 実行中のターンを止め、列の Prompt を捨てる。false は止められないことで、呼び手が `run` を中断する */
  readonly interrupt: Effect.Effect<boolean>
  /** Agent が終わり、Agent Sandbox が消えるまで */
  readonly run: (setup: RunSetup) => Effect.Effect<void, unknown>
  /** `run` がどう終わった後でも読める */
  readonly outcome: Effect.Effect<RunOutcome>
}

export type ShellProcess = {
  readonly write: (bytes: Uint8Array) => void
  readonly resize: (columns: number, rows: number) => void
  readonly exited: Effect.Effect<number>
}

export type ShellRequest = {
  readonly credentials: ReadonlyMap<HostPortKey, Credential>
  /** Shell には `kurumi` Plugin も Action の案内も渡さない */
  readonly codemodeConfig: string
  readonly deniedHosts: ReadonlySet<string>
  /** `RunSetup.revoked` と同じ */
  readonly revoked: AbortSignal
  readonly columns: number
  readonly rows: number
  readonly sessionId: string | undefined
  readonly agentId: string
  /** 端末からのバイト。開いた直後の分から、順に呼ぶ */
  readonly output: (bytes: Uint8Array) => void
  readonly log: (event: ShellGatewayEvent) => void
}

/** Claude Code と Docker で Run を動かす口。Host は Run の規則だけを持つ */
export class AgentSandbox extends Context.Service<
  AgentSandbox,
  {
    readonly start: (request: {
      readonly runId: string
      readonly sessionId: string
      readonly agentId: string
      /** 最初に渡す Prompt。あとの Prompt は `send` で渡す */
      readonly prompts: readonly Prompt[]
      /** 同期で、順に呼ぶ */
      readonly report: (report: RunReport) => void
    }) => AgentRun
    readonly shell: (
      request: ShellRequest,
    ) => Effect.Effect<ShellProcess, RunSetupError, Scope.Scope>
    /** 残った Agent Sandbox の Session の id。Sandbox 1 つにつき 1 つ */
    readonly leftovers: Effect.Effect<readonly string[], SandboxUnavailable>
    /** 残った Agent Sandbox を消し、消えたことを確かめる。Session を渡せばその Session だけ */
    readonly clear: (sessionId?: string) => Effect.Effect<void, SandboxUnavailable>
    /** Agent を作った 1 回ごとの識別子の名札で、その Agent の Agent Sandbox（Run と Shell）を消す。名前では決めない */
    readonly clearAgent: (agentId: string) => Effect.Effect<void, SandboxUnavailable>
    /** その Agent の名札を持つ Agent Sandbox のうち、Session の名札を持たない（Shell の）数 */
    readonly shellLeftovers: (agentId: string) => Effect.Effect<number, SandboxUnavailable>
    /** Host が落ちた後の照合。Agent Sandbox はもう無い */
    readonly unread: (
      sessionId: string,
      ids: readonly string[],
    ) => Effect.Effect<ReadonlySet<string>>
    readonly actions: Effect.Effect<readonly ImageAction[], unknown>
  }
>()('kurumi/host/AgentSandbox') {}
