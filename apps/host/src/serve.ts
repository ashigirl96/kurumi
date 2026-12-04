import {
  answerAccessRequestOnce,
  listUnannounced,
  markAnnounced,
} from '@kurumi/agent-runtime/access-requests'
import type { CheckJob, CheckVerdict } from '@kurumi/agent-runtime/check-verdict'
import {
  type AgentConfig,
  type CredentialGatewayPort,
  Runtime,
  type ScheduleConfig,
} from '@kurumi/agent-runtime/runtime'
import type { Sandbox } from '@kurumi/agent-runtime/sandbox'
import { lastPartCarries } from '@kurumi/agent-runtime/schedule-card'
import {
  type ScheduleLimits,
  listUnannouncedNotices,
  markNoticeAnnounced,
  setSchedule,
  stopFromNotice,
  userActor,
} from '@kurumi/agent-runtime/schedule-store'
import { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
import { ConnectionStore, readCredential } from '@kurumi/connections/store'
import { makeSlackAccessRequests } from '@kurumi/slack-channel/access-request'
import type { InteractReply, Interaction, Submission } from '@kurumi/slack-channel/approval'
import { makeSlackFetchAttachment } from '@kurumi/slack-channel/attachment'
import type { CreateAgentPort } from '@kurumi/slack-channel/create-agent'
import {
  type Token,
  callSlack,
  makeSlackDeliver,
  slackChannelName,
} from '@kurumi/slack-channel/deliver'
import { makeSlackIndicator } from '@kurumi/slack-channel/indicator'
import { scheduleActions } from '@kurumi/slack-channel/schedule-card'
import { makeSlackScheduleNotices, stopAction } from '@kurumi/slack-channel/schedule-notice'
import { makeSlackSchedulePress } from '@kurumi/slack-channel/schedule-press'
import { connectSocketMode } from '@kurumi/slack-channel/socket-mode'
import { Cause, Effect, Exit, Scope, type Semaphore } from 'effect'

import { type StartupFailure, failure } from './exit-codes.ts'
import { release } from './lock.ts'
import { agentDir } from './paths.ts'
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

const botUserIdOf = (apiBase: string, agent: string, botToken: Token) =>
  Effect.flatMap(botToken, (token) => callSlack(apiBase, 'auth.test', token, {})).pipe(
    Effect.flatMap((auth) =>
      auth.user_id ? Effect.succeed(auth.user_id) : Effect.fail(new Error('no user_id')),
    ),
    Effect.mapError((e) =>
      failure('credential', `cannot read the bot user of agent ${agent}: ${e.message}`),
    ),
  )

export const serve = (options: ServeOptions) =>
  Effect.gen(function* () {
    const { running, slackApiBase: apiBase } = options
    const serveScope = yield* Effect.scope
    const store = yield* ConnectionStore
    const runtimeDb = yield* AgentRuntimeDb
    const inDb = <A, E>(effect: Effect.Effect<A, E, AgentRuntimeDb>) =>
      effect.pipe(Effect.provideService(AgentRuntimeDb, runtimeDb))
    // 値は使うたびに保管から読むので、置き換えと停止は次の呼び出しから効く。
    const tokenOf = (agent: string, id: string, field: 'appToken' | 'botToken'): Token =>
      readCredential(id).pipe(
        Effect.provideService(ConnectionStore, store),
        Effect.mapError((e) => new Error(`cannot read the Slack app of agent ${agent}: ${e._tag}`)),
        Effect.flatMap((credential) =>
          credential?.[field] === undefined
            ? Effect.fail(new Error(`the Slack app of agent ${agent} has no ${field}`))
            : Effect.succeed(credential[field]),
        ),
      )
    const agentConfigOf = (agent: AgentSettings): AgentConfig => ({
      dir: agentDir(options.home, agent.name),
      model: agent.model,
      git: agent.git,
    })
    const botToken = (agent: string) => running.get(agent)?.slack.botToken

    // lock を取ってから呼ぶ。失敗したら scope を閉じて lock を放すので、Agent は動いている一覧に載らない。scope は足した順の逆に閉じる。
    const prepare = (agent: AgentSettings, lock: number) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(serveScope)
        return yield* Effect.gen(function* () {
          yield* Scope.addFinalizer(
            scope,
            Effect.sync(() => release(lock)),
          )
          const slack = {
            appToken: tokenOf(agent.name, agent.slackApp, 'appToken'),
            botToken: tokenOf(agent.name, agent.slackApp, 'botToken'),
          }
          const prepared: RunningAgent = {
            settings: agent,
            slack,
            botUserId: yield* botUserIdOf(apiBase, agent.name, slack.botToken),
            deliver: makeSlackDeliver({ botToken: slack.botToken, apiBase }),
            indicator: makeSlackIndicator({ botToken: slack.botToken, apiBase }),
            fetchAttachment: makeSlackFetchAttachment({ botToken: slack.botToken, apiBase }),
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

    const scheduleNotices = makeSlackScheduleNotices({
      apiBase,
      userId: options.slackUser,
      botToken,
      store: {
        unannounced: (agent) => inDb(listUnannouncedNotices(agent)),
        announced: (id, room, ts) => inDb(markNoticeAnnounced(id, room, ts)),
        stop: (agent, id, dm) => inDb(stopFromNotice(agent, id, dm, Date.now())),
      },
      log: (entry) => options.log(entry),
    })
    // Runtime は、起動の復旧で、動かす Agent の配達と表示を使うので、先に動いている一覧に載せる。
    const initial = yield* Effect.forEach(
      options.initial.settings.agents,
      (agent) => prepare(agent, options.initial.locks.get(agent.name)!),
      { concurrency: 'unbounded' },
    )
    const runtimeLayer = Runtime.layer({
      agents: Object.fromEntries(
        options.initial.settings.agents.map((agent) => [agent.name, agentConfigOf(agent)]),
      ),
      sandbox: options.sandbox,
      channels: {
        [slackChannelName]: (message) =>
          running.get(message.agent)?.deliver(message) ??
          Effect.fail(new Error(`agent ${message.agent} has no Slack app`)),
      },
      indicators: {
        [slackChannelName]: {
          show: (target) =>
            running.get(target.agent)?.indicator.show(target) ??
            Effect.fail(new Error(`agent ${target.agent} has no Slack app`)),
          clear: (target) =>
            running.get(target.agent)?.indicator.clear(target) ??
            Effect.fail(new Error(`agent ${target.agent} has no Slack app`)),
        },
      },
      attachments: {
        [slackChannelName]: (ref, dest, maxBytes, agent) =>
          running.get(agent)?.fetchAttachment(ref, dest, maxBytes) ??
          Effect.fail(new Error(`agent ${agent} has no Slack app`)),
      },
      credentialGateway: options.credentialGateway,
      runCheck: options.runCheck,
      checkSlots: options.checkSlots,
      occurrenceSlots: options.occurrenceSlots,
      scheduleLimits: options.scheduleLimits,
      onScheduleNotice: (agent) =>
        Effect.forkDetach(scheduleNotices.announce(agent)).pipe(Effect.asVoid),
      maintenance: { nightHour: memoryNightHour },
      ...(options.schedule && { schedule: options.schedule }),
    })
    yield* Effect.gen(function* () {
      const runtime = yield* Runtime
      const accessRequests = makeSlackAccessRequests({
        apiBase,
        userId: options.slackUser,
        botToken,
        store: {
          unannounced: (agent) => inDb(listUnannounced(agent)),
          announced: (id, dmTs) => inDb(markAnnounced(id, dmTs)),
          answer: (agent, id, answer, by) => inDb(answerAccessRequestOnce(agent, id, answer, by)),
        },
        log: (entry) => options.log(entry),
      })
      const schedulePress = makeSlackSchedulePress({
        apiBase,
        userId: options.slackUser,
        botToken,
        store: {
          carries: (agent, room, ts, id) => inDb(lastPartCarries(agent, room, ts, id)),
          switchDelivery: (id, user, delivery) =>
            inDb(setSchedule(id, userActor(user), { delivery })),
        },
        log: (entry) => options.log(entry),
      })
      const schedulePresses: Record<string, typeof schedulePress.press> = {
        [stopAction]: scheduleNotices.press,
        [scheduleActions['new-post']]: schedulePress.press,
        [scheduleActions.here]: schedulePress.press,
      }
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
            yield* runtime.setAgent(agent, agentConfigOf(app.settings))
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
            yield* connectSocketMode({
              appToken: app.slack.appToken,
              botToken: app.slack.botToken,
              botUserId: app.botUserId,
              apiBase,
              userId: options.slackUser,
              agent,
              receive: (input) =>
                runtime
                  .receive(input)
                  .pipe(
                    Effect.tap((outcome) =>
                      outcome === 'access-requested'
                        ? Effect.forkDetach(accessRequests.announce(agent))
                        : Effect.void,
                    ),
                  ),
              stop: runtime.stopFromIndicator,
              interact: (interaction, redeliver) => {
                if ('kind' in interaction) {
                  if (interaction.kind === 'create-agent-open')
                    return (options.createAgent?.open(interaction, agent) ?? Effect.void).pipe(
                      Effect.as(undefined),
                    )
                  if (interaction.kind === 'create-agent-submit')
                    return (
                      options.createAgent?.submit(interaction, agent) ?? Effect.succeed(undefined)
                    )
                  return options.interact?.(interaction) ?? Effect.succeed(undefined)
                }
                if (interaction.actionId.startsWith('access:'))
                  return accessRequests
                    .press(interaction, agent, redeliver)
                    .pipe(Effect.as(undefined))
                const pressSchedule = schedulePresses[interaction.actionId]
                if (pressSchedule)
                  return pressSchedule(interaction, agent).pipe(Effect.as(undefined))
                return options.interact?.(interaction) ?? Effect.succeed(undefined)
              },
              log: (entry) => options.log({ ...entry, agent }),
            })
            yield* Effect.forkScoped(accessRequests.announce(agent))
            yield* Effect.forkScoped(scheduleNotices.announce(agent))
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
          const app = running.get(settings.name)!
          yield* runtime.setAgent(settings.name, agentConfigOf(settings))
          running.set(settings.name, { ...app, settings })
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
