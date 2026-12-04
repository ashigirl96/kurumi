import type { Deliver, WorkingIndicator } from '@kurumi/agent-runtime/runtime'
import type { makeSlackFetchAttachment } from '@kurumi/slack-channel/attachment'
import type { Token } from '@kurumi/slack-channel/deliver'
import type { Scope } from 'effect'

import type { AgentSettings, WantedAgents } from './startup.ts'

/**
 * 動いている Agent。Slack の app の lock、接続、告知は `scope` が持つので、`scope` を閉じると、この Agent の分だけが閉じる。
 * `settings` は、動いている間に DB から読み直した値で置き換わる。
 */
export type RunningAgent = {
  readonly settings: AgentSettings
  readonly slack: { readonly appToken: Token; readonly botToken: Token }
  readonly botUserId: string
  readonly deliver: Deliver
  readonly indicator: WorkingIndicator
  readonly fetchAttachment: ReturnType<typeof makeSlackFetchAttachment>
  readonly scope: Scope.Closeable
}

export type RunningAgents = Map<string, RunningAgent>

export type AgentChanges = {
  /** Slack の app を外された、Agent ごと消された、別の app に付け替えられた Agent の名前 */
  readonly stop: readonly string[]
  /** app が同じまま、モデルか git の名前が変わった Agent */
  readonly refresh: readonly AgentSettings[]
  /** 動いていない Agent と、`stop` の後で付け替えた app で動かし直す Agent */
  readonly start: readonly AgentSettings[]
}

/**
 * 動いている一覧と、DB から読んだ望みとの差。
 * 検査を通らなくなっただけの動いている Agent は止めない。Assignment の付け替えの途中で、走っているターンを巻き込まないため。
 */
export const diffAgents = (
  running: ReadonlyMap<string, { readonly settings: AgentSettings }>,
  wanted: WantedAgents,
): AgentChanges => {
  const stop = [...running]
    .filter(([name, { settings }]) => wanted.apps.get(name) !== settings.slackApp)
    .map(([name]) => name)
  const stopped = new Set(stop)
  const kept = (name: string) => (stopped.has(name) ? undefined : running.get(name)?.settings)
  return {
    stop,
    refresh: wanted.runnable.filter((a) => {
      const old = kept(a.name)
      return (
        old !== undefined &&
        (old.model !== a.model || old.git.name !== a.git.name || old.git.email !== a.git.email)
      )
    }),
    start: wanted.runnable.filter((a) => kept(a.name) === undefined),
  }
}
