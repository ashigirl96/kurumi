import type { ChannelInbox, ChannelPort } from '@kurumi/agent-runtime/runtime'
import { ConnectionStore, readCredential } from '@kurumi/connections/store'
import { Effect, type Scope } from 'effect'
import { z } from 'zod'

import { makeSlackAccessRequests } from './access-request.ts'
import type { InteractReply, Interaction, Submission } from './approval.ts'
import { makeSlackFetchAttachment } from './attachment.ts'
import { type CreateAgentOpen, type CreateAgentSubmit, createAgentId } from './create-agent.ts'
import {
  type SlackApiOptions,
  type Token,
  callSlack,
  defaultApiBase,
  makeSlackDeliver,
} from './deliver.ts'
import { makeSlackIndicator } from './indicator.ts'
import { makeSlackReadMessageLink } from './message-link.ts'
import { scheduleActions } from './schedule-card.ts'
import { makeSlackScheduleNotices, stopAction } from './schedule-notice.ts'
import { makeSlackSchedulePress } from './schedule-press.ts'
import { connectSocketMode } from './socket-mode.ts'

/** Agent の Slack の app。値は使うたびに保管から読むので、置き換えと停止は次の呼び出しから効く */
export type SlackApp = { readonly appToken: Token; readonly botToken: Token }

export const slackAppOf = (agent: { readonly name: string; readonly slackApp: string }) =>
  Effect.gen(function* () {
    const store = yield* ConnectionStore
    const tokenOf = (field: 'appToken' | 'botToken'): Token =>
      readCredential(agent.slackApp).pipe(
        Effect.provideService(ConnectionStore, store),
        Effect.mapError(
          (e) => new Error(`cannot read the Slack app of agent ${agent.name}: ${e._tag}`),
        ),
        Effect.flatMap((credential) =>
          credential?.[field] === undefined
            ? Effect.fail(new Error(`the Slack app of agent ${agent.name} has no ${field}`))
            : Effect.succeed(credential[field]),
        ),
      )
    return { appToken: tokenOf('appToken'), botToken: tokenOf('botToken') } satisfies SlackApp
  })

/** Agent の bot の user id。自分の発言を除き、メンションを見つけるのに使う */
export const botUserIdOf = (app: SlackApp, env: SlackApiOptions) =>
  Effect.flatMap(app.botToken, (token) =>
    callSlack(env.apiBase ?? defaultApiBase, 'auth.test', token, {}),
  ).pipe(
    Effect.flatMap((auth) =>
      auth.user_id ? Effect.succeed(auth.user_id) : Effect.fail(new Error('no user_id')),
    ),
  )

export const makeSlackChannel = (app: SlackApp, env: SlackApiOptions): ChannelPort => {
  const options = { botToken: app.botToken, ...env }
  return {
    deliver: makeSlackDeliver(options),
    indicator: makeSlackIndicator(options),
    fetchAttachment: makeSlackFetchAttachment(options),
    readMessageLink: makeSlackReadMessageLink(options),
  }
}

export type SlackChannelEnv = SlackApiOptions & {
  /** Kurumi Home の利用者。設定は動いている間に変わるので、使うたびに読む */
  readonly userId: Effect.Effect<string, Error>
  readonly log: (entry: object) => void
}

export type SlackChannelRun = SlackChannelEnv & {
  readonly agent: string
  readonly botUserId: string
  /** この Channel が扱わない押下と操作（承認の答え、Agent を作るショートカット）。Kurumi Home 全体で 1 つの持ち主が受ける */
  readonly interact: (
    interaction: Interaction | Submission | CreateAgentOpen | CreateAgentSubmit,
  ) => Effect.Effect<InteractReply, unknown>
}

/**
 * Agent の Slack の app の受信を始める。Socket Mode の接続と、利用許可の依頼・予定の知らせの案内は、呼び出した scope が持つ。
 * 閉じるのは Agent ごとなので、1 つの app の停止は、別の Agent の app に及ばない。
 */
export const runSlackChannel = (
  app: SlackApp,
  env: SlackChannelRun,
  inbox: ChannelInbox,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { agent } = env
    const options = {
      agent,
      apiBase: env.apiBase,
      userId: env.userId,
      botToken: app.botToken,
      log: env.log,
    }
    const accessRequests = makeSlackAccessRequests({
      ...options,
      store: inbox.accessRequests,
    })
    const scheduleNotices = makeSlackScheduleNotices({
      ...options,
      store: inbox.scheduleNotices,
    })
    const schedulePress = makeSlackSchedulePress({
      ...options,
      store: inbox.schedulePosts,
    })
    const schedulePresses: Record<string, typeof schedulePress.press> = {
      [stopAction]: scheduleNotices.press,
      [scheduleActions['new-post']]: schedulePress.press,
      [scheduleActions.here]: schedulePress.press,
    }
    yield* connectSocketMode({
      appToken: app.appToken,
      botToken: app.botToken,
      botUserId: env.botUserId,
      apiBase: env.apiBase,
      userId: env.userId,
      agent,
      receive: (input) =>
        inbox
          .receive(input)
          .pipe(
            Effect.tap((outcome) =>
              outcome === 'access-requested'
                ? Effect.forkDetach(accessRequests.announce)
                : Effect.void,
            ),
          ),
      joined: (join) =>
        inbox
          .joined(join)
          .pipe(
            Effect.tap((outcome) =>
              outcome === 'access-requested'
                ? Effect.forkDetach(accessRequests.announce)
                : Effect.void,
            ),
          ),
      stop: inbox.stopFromIndicator,
      interact: (interaction, redeliver) => {
        if ('kind' in interaction) return env.interact(interaction)
        if (interaction.actionId.startsWith('access:'))
          return accessRequests.press(interaction, redeliver).pipe(Effect.as(undefined))
        const pressSchedule = schedulePresses[interaction.actionId]
        if (pressSchedule) return pressSchedule(interaction).pipe(Effect.as(undefined))
        return env.interact(interaction)
      },
      log: (entry) => env.log({ ...entry, agent }),
    })
    yield* inbox.scheduleNotices.onNotice(agent, scheduleNotices.announce)
    yield* Effect.forkScoped(accessRequests.announce)
    yield* Effect.forkScoped(scheduleNotices.announce)
  })

/** Agent の app から、利用者の DM に 1 通送る */
export const notifyUser = (
  app: SlackApp,
  env: SlackApiOptions & Pick<SlackChannelEnv, 'userId'>,
  text: string,
) =>
  Effect.all([app.botToken, env.userId]).pipe(
    Effect.flatMap(([token, channel]) =>
      callSlack(env.apiBase ?? defaultApiBase, 'chat.postMessage', token, {
        channel,
        text,
        unfurl_links: false,
        unfurl_media: false,
      }),
    ),
    Effect.asVoid,
  )

const commandsScope = 'commands'
const joinEvent = 'member_joined_channel'

/** 名前は 24 字、説明は 150 字まで */
const createAgentShortcut = {
  name: 'Agent を作る',
  type: 'global',
  callback_id: createAgentId,
  description: '名前を決めて、新しい Agent と Slack の app を作ります。',
} as const

export const slackManifest = (appName: string) => ({
  display_information: { name: appName },
  features: {
    app_home: {
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    },
    bot_user: { display_name: appName, always_online: false },
    agent_view: {
      agent_description: `${appName} は、チャットで頼まれた作業を進めるエージェントです。`,
    },
    shortcuts: [createAgentShortcut],
  },
  oauth_config: {
    // channels:join と channels:manage は与えず、bot が自分からチャンネルに入れないようにする。
    scopes: {
      bot: [
        'chat:write',
        'im:history',
        'im:read',
        'channels:history',
        'groups:history',
        'channels:read',
        'groups:read',
        'users:read',
        'assistant:write',
        'files:read',
        'files:write',
        // ショートカットに要る。無いと、Slack は manifest を invalid_manifest で断る。
        commandsScope,
      ],
      // 添付ファイルは bot の権限で取り込む。user に files:read を与えると、Slack の公式 MCP が bot の参加していないチャンネルの添付ファイルの中身まで読める。
      user: ['search:read.public', 'channels:history', 'chat:write'],
    },
    redirect_urls: ['http://127.0.0.1:53682/callback'],
    // PKCE を有効にすると app は公開クライアントになり、戻せない。
    pkce_enabled: false,
  },
  settings: {
    event_subscriptions: {
      bot_events: [
        'message.im',
        'message.channels',
        'message.groups',
        'agent_session_stopped',
        joinEvent,
      ],
    },
    interactivity: { is_enabled: true },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    // 鍵を省いた manifest を当て直すと、Slack は MCP サーバーを Off に戻す。
    is_mcp_enabled: true,
    token_rotation_enabled: false,
    // Host は app-level token の更新を持たず、有効にすると後から外せないため。
    app_level_token_rotation_enabled: false,
  },
})

export const createAppUrl = (appName: string) =>
  `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest(appName)))}`

const Exported = z.looseObject({
  features: z
    .looseObject({
      shortcuts: z.array(z.looseObject({ callback_id: z.string().optional() })).optional(),
    })
    .optional(),
  oauth_config: z
    .looseObject({ scopes: z.looseObject({ bot: z.array(z.string()).optional() }).optional() })
    .optional(),
  settings: z
    .looseObject({
      event_subscriptions: z.looseObject({ bot_events: z.array(z.string()).optional() }).optional(),
    })
    .optional(),
})

/**
 * 作った後の app の manifest に、Agent を作るショートカットと、それに要る `commands` の scope と、bot が加わった出来事の購読を足す。
 * 全部が入っていれば undefined
 */
export const withShortcutAndJoinEvent = (exported: Record<string, unknown>) => {
  const manifest = Exported.parse(exported)
  const shortcuts = manifest.features?.shortcuts ?? []
  const bot = manifest.oauth_config?.scopes?.bot ?? []
  const events = manifest.settings?.event_subscriptions?.bot_events ?? []
  const hasShortcut = shortcuts.some((s) => s.callback_id === createAgentId)
  if (hasShortcut && bot.includes(commandsScope) && events.includes(joinEvent)) return undefined
  return {
    ...manifest,
    settings: {
      ...manifest.settings,
      event_subscriptions: {
        ...manifest.settings?.event_subscriptions,
        bot_events: [...new Set([...events, joinEvent])],
      },
    },
    features: {
      ...manifest.features,
      shortcuts: hasShortcut ? shortcuts : [...shortcuts, createAgentShortcut],
    },
    oauth_config: {
      ...manifest.oauth_config,
      scopes: { ...manifest.oauth_config?.scopes, bot: [...new Set([...bot, commandsScope])] },
    },
  }
}
