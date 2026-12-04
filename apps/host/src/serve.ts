import {
  answerAccessRequestOnce,
  listUnannounced,
  markAnnounced,
} from '@kurumi/agent-runtime/access-requests'
import {
  type CredentialGatewayPort,
  Runtime,
  type ScheduleConfig,
} from '@kurumi/agent-runtime/runtime'
import type { Sandbox } from '@kurumi/agent-runtime/sandbox'
import {
  type ScheduleLimits,
  listUnannouncedNotices,
  markNoticeAnnounced,
  scheduleOfPost,
  setSchedule,
  stopFromNotice,
  userActor,
} from '@kurumi/agent-runtime/schedule-store'
import { AgentRuntimeDb } from '@kurumi/agent-runtime/store'
import { ConnectionStore, readCredential } from '@kurumi/connections/store'
import { makeSlackAccessRequests } from '@kurumi/slack-channel/access-request'
import type { InteractReply, Interaction, Submission } from '@kurumi/slack-channel/approval'
import {
  type Token,
  callSlack,
  makeSlackDeliver,
  slackChannelName,
} from '@kurumi/slack-channel/deliver'
import { makeSlackDraftPad } from '@kurumi/slack-channel/draft'
import { makeSlackIndicator } from '@kurumi/slack-channel/indicator'
import { scheduleActions } from '@kurumi/slack-channel/registration-message'
import { makeSlackScheduleNotices, stopAction } from '@kurumi/slack-channel/schedule-notice'
import { makeSlackSchedulePress } from '@kurumi/slack-channel/schedule-press'
import { connectSocketMode } from '@kurumi/slack-channel/socket-mode'
import { Effect } from 'effect'

import { failure } from './exit-codes.ts'
import { agentDir } from './paths.ts'
import type { HostSettings } from './startup.ts'

// Agent の Memory を統合する夜の始まり（ホストのローカル時間）。
const memoryNightHour = 3

const noSlackApp = (agent: string) => Effect.fail(new Error(`agent ${agent} has no Slack app`))

export type ServeOptions = {
  readonly home: string
  readonly settings: HostSettings
  readonly slackUser: Effect.Effect<string, Error>
  readonly sandbox: Sandbox
  readonly credentialGateway: CredentialGatewayPort
  /** ボタンの押下。承認依頼の答えを受ける */
  readonly interact?: (interaction: Interaction | Submission) => Effect.Effect<InteractReply>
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
    const { settings, slackApiBase: apiBase } = options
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
    const apps = yield* Effect.forEach(
      settings.agents,
      (agent) => {
        const slack = {
          appToken: tokenOf(agent.name, agent.slackApp, 'appToken'),
          botToken: tokenOf(agent.name, agent.slackApp, 'botToken'),
        }
        return botUserIdOf(apiBase, agent.name, slack.botToken).pipe(
          Effect.map((botUserId) => ({ agent: agent.name, slack, botUserId })),
        )
      },
      { concurrency: 'unbounded' },
    )
    const delivers = new Map(
      apps.map((app) => [app.agent, makeSlackDeliver({ botToken: app.slack.botToken, apiBase })]),
    )
    const indicators = new Map(
      apps.map((app) => [app.agent, makeSlackIndicator({ botToken: app.slack.botToken, apiBase })]),
    )
    const botTokens = new Map(apps.map((app) => [app.agent, app.slack.botToken]))
    const scheduleNotices = makeSlackScheduleNotices({
      apiBase,
      userId: options.slackUser,
      botToken: (agent) => botTokens.get(agent),
      store: {
        unannounced: (agent) => inDb(listUnannouncedNotices(agent)),
        announced: (id, room, ts) => inDb(markNoticeAnnounced(id, room, ts)),
        stop: (agent, id, dm) => inDb(stopFromNotice(agent, id, dm, Date.now())),
      },
      log: (entry) => options.log(entry),
    })
    const draftPads = new Map(
      apps.map((app) => [app.agent, makeSlackDraftPad({ botToken: app.slack.botToken, apiBase })]),
    )
    const runtimeLayer = Runtime.layer({
      agents: Object.fromEntries(
        settings.agents.map((agent) => [
          agent.name,
          {
            dir: agentDir(options.home, agent.name),
            model: agent.model,
            git: agent.git,
          },
        ]),
      ),
      sandbox: options.sandbox,
      channels: {
        [slackChannelName]: (message) =>
          delivers.get(message.agent)?.(message) ??
          Effect.fail(new Error(`agent ${message.agent} has no Slack app`)),
      },
      indicators: {
        [slackChannelName]: {
          show: (target) =>
            indicators.get(target.agent)?.show(target) ??
            Effect.fail(new Error(`agent ${target.agent} has no Slack app`)),
          clear: (target) =>
            indicators.get(target.agent)?.clear(target) ??
            Effect.fail(new Error(`agent ${target.agent} has no Slack app`)),
        },
      },
      drafts: {
        [slackChannelName]: {
          post: (target, text) =>
            draftPads.get(target.agent)?.post(target, text) ?? noSlackApp(target.agent),
          edit: (target, id, text) =>
            draftPads.get(target.agent)?.edit(target, id, text) ?? noSlackApp(target.agent),
          remove: (target, id) =>
            draftPads.get(target.agent)?.remove(target, id) ?? noSlackApp(target.agent),
        },
      },
      credentialGateway: options.credentialGateway,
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
        botToken: (agent) => botTokens.get(agent),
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
        botToken: (agent) => botTokens.get(agent),
        store: {
          scheduleOf: (agent, room, ts) => inDb(scheduleOfPost(agent, room, ts)),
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
      for (const app of apps) {
        options.log({ event: 'slack-app', agent: app.agent, botUserId: app.botUserId })
        yield* connectSocketMode({
          appToken: app.slack.appToken,
          botToken: app.slack.botToken,
          botUserId: app.botUserId,
          apiBase,
          userId: options.slackUser,
          agent: app.agent,
          receive: (input) =>
            runtime
              .receive(input)
              .pipe(
                Effect.tap((outcome) =>
                  outcome === 'access-requested'
                    ? Effect.forkDetach(accessRequests.announce(app.agent))
                    : Effect.void,
                ),
              ),
          stop: runtime.stopFromIndicator,
          interact: (interaction, redeliver) => {
            if ('kind' in interaction)
              return options.interact?.(interaction) ?? Effect.succeed(undefined)
            if (interaction.actionId.startsWith('access:'))
              return accessRequests
                .press(interaction, app.agent, redeliver)
                .pipe(Effect.as(undefined))
            const pressSchedule = schedulePresses[interaction.actionId]
            if (pressSchedule)
              return pressSchedule(interaction, app.agent).pipe(Effect.as(undefined))
            return options.interact?.(interaction) ?? Effect.succeed(undefined)
          },
          log: (entry) => options.log({ ...entry, agent: app.agent }),
        })
        yield* Effect.forkScoped(accessRequests.announce(app.agent))
        yield* Effect.forkScoped(scheduleNotices.announce(app.agent))
      }
      yield* Effect.never
    }).pipe(Effect.provide(runtimeLayer))
  })
