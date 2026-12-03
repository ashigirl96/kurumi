import {
  type CredentialGatewayPort,
  type InboundInput,
  Runtime,
} from '@kurumi/agent-runtime/runtime'
import type { Sandbox } from '@kurumi/agent-runtime/sandbox'
import { ConnectionStore, readCredential } from '@kurumi/connections/store'
import type { InteractReply, Interaction, Submission } from '@kurumi/slack-channel/approval'
import {
  type Token,
  callSlack,
  makeSlackDeliver,
  slackChannelName,
} from '@kurumi/slack-channel/deliver'
import { makeSlackIndicator } from '@kurumi/slack-channel/indicator'
import { connectSocketMode } from '@kurumi/slack-channel/socket-mode'
import { Effect } from 'effect'

import { failure } from './exit-codes.ts'
import { agentDir } from './paths.ts'
import type { HostSettings } from './startup.ts'

// Agent の Memory を統合する夜の始まり（ホストのローカル時間）。
const memoryNightHour = 3

export type ServeOptions = {
  readonly home: string
  readonly instance: string
  readonly settings: HostSettings
  readonly sandbox: Sandbox
  readonly credentialGateway: CredentialGatewayPort
  /** ボタンの押下。承認依頼の答えを受ける */
  readonly interact?: (interaction: Interaction | Submission) => Effect.Effect<InteractReply>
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

const accessGuidance = (instance: string, input: InboundInput) =>
  [
    `この会話では、まだ ${input.agent} を使えません。Kurumi を動かしているマシンで、次のどちらかを流してください。`,
    `利用者のみ: \`kurumi access set ${instance} --agent ${input.agent} --conversation ${input.room} --access user\``,
    `全員: \`kurumi access set ${instance} --agent ${input.agent} --conversation ${input.room} --access everyone\`（その Agent の記憶、作業場所、資格情報をこの会話のメンバーに見せてよい場合だけ）`,
  ].join('\n')

export const serve = (options: ServeOptions) =>
  Effect.gen(function* () {
    const { settings, slackApiBase: apiBase } = options
    const store = yield* ConnectionStore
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
    const runtimeLayer = Runtime.layer({
      agents: Object.fromEntries(
        settings.agents.map((agent) => [
          agent.name,
          {
            dir: agentDir(options.home, options.instance, agent.name),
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
      credentialGateway: options.credentialGateway,
      maintenance: { nightHour: memoryNightHour },
    })
    yield* Effect.gen(function* () {
      const runtime = yield* Runtime
      for (const app of apps) {
        options.log({ event: 'slack-app', agent: app.agent, botUserId: app.botUserId })
        const guide = (input: InboundInput) =>
          Effect.flatMap(app.slack.botToken, (token) =>
            callSlack(apiBase, 'chat.postEphemeral', token, {
              channel: input.room,
              ...(input.threadRoot !== undefined && { thread_ts: input.threadRoot }),
              user: input.sender,
              text: accessGuidance(options.instance, input),
            }),
          ).pipe(
            Effect.catch((error) =>
              Effect.sync(() =>
                options.log({ event: 'guidance-failed', agent: app.agent, detail: error.message }),
              ),
            ),
          )
        yield* connectSocketMode({
          appToken: app.slack.appToken,
          botToken: app.slack.botToken,
          botUserId: app.botUserId,
          apiBase,
          userId: settings.slackUserId,
          agent: app.agent,
          receive: (input) =>
            runtime
              .receive(input)
              .pipe(
                Effect.tap((outcome) => (outcome === 'not-allowed' ? guide(input) : Effect.void)),
              ),
          stop: runtime.stopFromIndicator,
          ...(options.interact && { interact: options.interact }),
          log: (entry) => options.log({ ...entry, agent: app.agent }),
        })
      }
      yield* Effect.never
    }).pipe(Effect.provide(runtimeLayer))
  })
