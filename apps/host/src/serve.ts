import {
  type AgentConfig,
  type CredentialGatewayPort,
  Runtime,
  type ScheduleConfig,
} from '@kurumi/agent-runtime/runtime'
import type { Sandbox } from '@kurumi/agent-runtime/sandbox/agent-sandbox'
import type { CheckJob, CheckVerdict } from '@kurumi/agent-runtime/schedule/check-verdict'
import type { ScheduleLimits } from '@kurumi/agent-runtime/schedule/store'
import { ConnectionStore } from '@kurumi/connections/store'
import { type StartupFailure, failure } from '@kurumi/home/exit-codes'
import { release } from '@kurumi/home/lock'
import { agentDir } from '@kurumi/home/paths'
import type { InteractReply, Interaction, Submission } from '@kurumi/slack-channel/approval'
import {
  type SlackChannelRun,
  botUserIdOf,
  makeSlackChannel,
  runSlackChannel,
  slackAppOf,
} from '@kurumi/slack-channel/channel'
import type { CreateAgentPort } from '@kurumi/slack-channel/create-agent'
import { slackChannelName } from '@kurumi/slack-channel/deliver'
import { Cause, Effect, Exit, Scope, type Semaphore } from 'effect'

import { type RunningAgent, type RunningAgents, diffAgents } from './running-agents.ts'
import type { AgentSettings, HostSettings, WantedAgents } from './startup.ts'

// Agent の Memory を統合する夜の始まり（ホストのローカル時間）。
const memoryNightHour = 3

// CLI の変更が効くまでの上限。管理の CLI の要求を読み直す間隔に合わせる。
const reloadInterval = '1 second'

export type ServeOptions = {
  readonly home: string
  /** 起動の検査を通った Agent と、その Slack の app の lock の fd */
  readonly initial: {
    readonly settings: HostSettings
    readonly locks: ReadonlyMap<string, number>
  }
  /** 動いている Agent。承認の依頼など、Agent の app から送る側も、ここから Agent の bot のトークンを引く */
  readonly running: RunningAgents
  /** 動かす Agent の望み。動いている間、数秒ごとに DB から読み直す */
  readonly wanted: Effect.Effect<WantedAgents, unknown>
  /** 起動の後に足す Agent の、Slack の app の lock */
  readonly lock: (agent: AgentSettings) => Effect.Effect<number, StartupFailure>
  readonly slackUser: Effect.Effect<string, Error>
  readonly sandbox: Sandbox
  readonly credentialGateway: CredentialGatewayPort
  readonly runCheck: (job: CheckJob) => Promise<CheckVerdict>
  readonly checkSlots: Semaphore.Semaphore
  /** ボタンの押下。承認依頼の答えを受ける */
  readonly interact?: (interaction: Interaction | Submission) => Effect.Effect<InteractReply>
  /** Agent を作るショートカットとモーダル。無ければ、その操作は何もしない */
  readonly createAgent?: CreateAgentPort
  /** 予定の回のターンが同時に動ける数。設定を使うたびに読む */
  readonly occurrenceSlots: Effect.Effect<number>
  /** 利用者以外の予定の上限と期限。Agent の設定を使うたびに読む */
  readonly scheduleLimits: (agent: string) => Effect.Effect<ScheduleLimits>
  /** 予定の見回りの時計。試験だけが渡す */
  readonly schedule?: ScheduleConfig
  readonly slackApiBase: string
  readonly log: (entry: object) => void
}

// Kurumi Home 全体で 1 つの持ち主が受ける操作（承認の答えと Agent を作るショートカット）。Channel が扱わない押下の落ち先。
const homeInteract =
  (options: ServeOptions, agent: string): SlackChannelRun['interact'] =>
  (interaction) => {
    if ('kind' in interaction) {
      if (interaction.kind === 'create-agent-open')
        return (options.createAgent?.open(interaction, agent) ?? Effect.void).pipe(
          Effect.as(undefined),
        )
      if (interaction.kind === 'create-agent-submit')
        return options.createAgent?.submit(interaction, agent) ?? Effect.succeed(undefined)
    }
    return options.interact?.(interaction) ?? Effect.succeed(undefined)
  }

export const serve = (options: ServeOptions) =>
  Effect.gen(function* () {
    const { running, slackApiBase: apiBase } = options
    const serveScope = yield* Effect.scope
    const store = yield* ConnectionStore
    const agentConfigOf = (app: RunningAgent): AgentConfig => ({
      dir: agentDir(options.home, app.settings.name),
      model: app.settings.model,
      git: app.settings.git,
      channels: { [slackChannelName]: app.channel },
    })

    // lock を取ってから呼ぶ。失敗したら scope を閉じて lock を放すので、Agent は動いている一覧に載らない。scope は足した順の逆に閉じる。
    const prepare = (agent: AgentSettings, lock: number) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(serveScope)
        return yield* Effect.gen(function* () {
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => release(lock)),
          )
          const slack = yield* slackAppOf(agent).pipe(Effect.provideService(ConnectionStore, store))
          const prepared: RunningAgent = {
            settings: agent,
            slack,
            botUserId: yield* botUserIdOf(slack, { apiBase }).pipe(
              Effect.mapError((e) =>
                failure(
                  'credential',
                  `cannot read the bot user of agent ${agent.name}: ${e.message}`,
                ),
              ),
            ),
            channel: makeSlackChannel(slack, { apiBase }),
            scope,
          }
          running.set(agent.name, prepared)
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => void running.delete(agent.name)),
          )
          return prepared
        }).pipe(Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))))
      })

    // Runtime は、起動の復旧で、動かす Agent の配達と表示を使うので、先に動いている一覧に載せる。
    const initial = yield* Effect.forEach(
      options.initial.settings.agents,
      (agent) => prepare(agent, options.initial.locks.get(agent.name)!),
      { concurrency: 'unbounded' },
    )
    const runtimeLayer = Runtime.layer({
      agents: Object.fromEntries(initial.map((app) => [app.settings.name, agentConfigOf(app)])),
      sandbox: options.sandbox,
      credentialGateway: options.credentialGateway,
      runCheck: options.runCheck,
      checkSlots: options.checkSlots,
      occurrenceSlots: options.occurrenceSlots,
      scheduleLimits: options.scheduleLimits,
      maintenance: { nightHour: memoryNightHour },
      ...(options.schedule && { schedule: options.schedule }),
    })
    yield* Effect.gen(function* () {
      const runtime = yield* Runtime
      // Agent を外すときだけ、Runtime からも外してターンを止める。Host が止まるときは、ターンの受信と記録を残して Recovery に任せる。
      const removing = new Set<string>()
      const stopAgent = (agent: string) =>
        Effect.suspend(() => {
          const app = running.get(agent)
          if (!app) return Effect.void
          removing.add(agent)
          return Scope.close(app.scope, Exit.void)
        })
      // 外すときは、告知と接続を閉じ、ターンを止め、動いている一覧から外し、lock を放す順に進む。止めたターンが、一覧に残る配達と表示を使って終わるため。
      const connect = (app: RunningAgent) =>
        Scope.provide(app.scope)(
          Effect.gen(function* () {
            const agent = app.settings.name
            yield* runtime.setAgent(agent, agentConfigOf(app))
            yield* Scope.addFinalizer(
              app.scope,
              Effect.suspend(() =>
                removing.delete(agent)
                  ? runtime.removeAgent(agent).pipe(
                      Effect.catchCause((cause) =>
                        Effect.sync(() =>
                          options.log({
                            event: 'agent-stop-failed',
                            agent,
                            detail: Cause.pretty(cause),
                          }),
                        ),
                      ),
                    )
                  : Effect.void,
              ),
            )
            options.log({ event: 'slack-app', agent, botUserId: app.botUserId })
            yield* runSlackChannel(
              app.slack,
              {
                apiBase,
                userId: options.slackUser,
                agent,
                botUserId: app.botUserId,
                interact: homeInteract(options, agent),
                log: (entry) => options.log(entry),
              },
              runtime.inbox,
            )
          }),
        ).pipe(Effect.onError(() => stopAgent(app.settings.name)))
      for (const app of initial) yield* connect(app)

      // 同じ理由を毎回ログに出さないよう、理由が変わったときだけ出す。
      const reported = new Map<string, string>()
      let reloadFailure: string | undefined
      const reload = Effect.gen(function* () {
        const wanted = yield* options.wanted
        const changes = diffAgents(running, wanted)
        for (const agent of changes.stop) {
          options.log({ event: 'agent-stopped', agent })
          yield* stopAgent(agent)
        }
        for (const settings of changes.refresh) {
          const app = { ...running.get(settings.name)!, settings }
          yield* runtime.setAgent(settings.name, agentConfigOf(app))
          running.set(settings.name, app)
        }
        const problems = new Map(wanted.rejected)
        yield* Effect.forEach(
          changes.start,
          (settings) =>
            options.lock(settings).pipe(
              Effect.flatMap((lock) => prepare(settings, lock)),
              Effect.flatMap(connect),
              Effect.catchTag('StartupFailure', (e) =>
                Effect.sync(() => void problems.set(settings.name, e.detail)),
              ),
            ),
          { concurrency: 'unbounded', discard: true },
        )
        for (const [agent, reason] of problems)
          if (reported.get(agent) !== reason) {
            options.log({ event: 'agent-rejected', agent, reason, running: running.has(agent) })
            reported.set(agent, reason)
          }
        for (const agent of reported.keys()) if (!problems.has(agent)) reported.delete(agent)
        reloadFailure = undefined
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            const detail = Cause.pretty(cause)
            if (detail !== reloadFailure) options.log({ event: 'reload-failed', detail })
            reloadFailure = detail
          }),
        ),
      )
      yield* reload.pipe(Effect.delay(reloadInterval), Effect.forever, Effect.forkScoped)
      yield* Effect.never
    }).pipe(Effect.provide(runtimeLayer))
  })
