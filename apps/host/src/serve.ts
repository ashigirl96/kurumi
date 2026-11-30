import { type CredentialGatewayPort, Runtime } from '@kurumi/agent-runtime/runtime'
import type { Sandbox } from '@kurumi/agent-runtime/sandbox'
import { callSlack, makeSlackDeliver, slackChannelName } from '@kurumi/slack-channel/deliver'
import { connectSocketMode } from '@kurumi/slack-channel/socket-mode'
import { Effect } from 'effect'

import { dbLayer } from './db.ts'
import { failure } from './exit-codes.ts'
import { agentDir, instanceDbPath } from './paths.ts'
import type { AgentValues, HostSettings } from './startup.ts'

export type ServeOptions = {
  readonly home: string
  readonly instance: string
  readonly settings: HostSettings
  readonly values: Readonly<Record<string, AgentValues>>
  readonly sandbox: Sandbox
  readonly credentialGateway: CredentialGatewayPort
  readonly slackApiBase: string
  readonly log: (entry: object) => void
}

const botUserIdOf = (apiBase: string, agent: string, botToken: string) =>
  callSlack(apiBase, 'auth.test', botToken, {}).pipe(
    Effect.flatMap((auth) =>
      auth.user_id ? Effect.succeed(auth.user_id) : Effect.fail(new Error('no user_id')),
    ),
    Effect.mapError((e) =>
      failure('credential', `cannot read the bot user of agent ${agent}: ${e.message}`),
    ),
  )

/** 1 つの Runtime で Agent ごとの値を持ち、Slack の app ごとに Socket Mode で繋ぐ。受信の宛先は届いた app の Agent。 */
export const serve = (options: ServeOptions) =>
  Effect.gen(function* () {
    const { settings, values, slackApiBase: apiBase } = options
    const apps = yield* Effect.forEach(
      settings.agents,
      (agent) => {
        const { slack } = values[agent.name]!
        return botUserIdOf(apiBase, agent.name, slack.botToken).pipe(
          Effect.map((botUserId) => ({ agent: agent.name, slack, botUserId })),
        )
      },
      { concurrency: 'unbounded' },
    )
    const delivers = new Map(
      apps.map((app) => [app.agent, makeSlackDeliver({ botToken: app.slack.botToken, apiBase })]),
    )
    const runtimeLayer = Runtime.layer({
      agents: Object.fromEntries(
        settings.agents.map((agent) => [
          agent.name,
          {
            dir: agentDir(options.home, options.instance, agent.name),
            instructions: agent.instructions,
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
      onApprovalRequest: () => Effect.void,
      credentialGateway: options.credentialGateway,
    })
    yield* Effect.gen(function* () {
      const runtime = yield* Runtime
      for (const app of apps) {
        options.log({ event: 'slack-app', agent: app.agent, botUserId: app.botUserId })
        yield* connectSocketMode({
          appToken: app.slack.appToken,
          apiBase,
          userId: settings.slackUserId,
          agent: app.agent,
          receive: runtime.receive,
          log: (entry) => options.log({ ...entry, agent: app.agent }),
        })
      }
      yield* Effect.never
    }).pipe(
      Effect.provide(runtimeLayer),
      Effect.provide(dbLayer(instanceDbPath(options.home, options.instance), 'check')),
    )
  })
