import { createAgentId } from '@kurumi/slack-channel/create-agent'
import { z } from 'zod'

/** 名前は 24 字、説明は 150 字まで */
const commandsScope = 'commands'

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
      // user の files:read は、Slack の公式 MCP の slack_read_file が、後のターンで添付ファイルを取り直すのに要る。
      user: ['search:read.public', 'channels:history', 'chat:write', 'files:read'],
    },
    redirect_urls: ['http://127.0.0.1:53682/callback'],
    // PKCE を有効にすると app は公開クライアントになり、戻せない。
    pkce_enabled: false,
  },
  settings: {
    event_subscriptions: {
      bot_events: ['message.im', 'message.channels', 'message.groups', 'agent_session_stopped'],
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
})

/** 作った後の app の manifest に、Agent を作るショートカットと、それに要る `commands` の scope を足す。両方が入っていれば undefined */
export const withCreateAgentShortcut = (exported: Record<string, unknown>) => {
  const manifest = Exported.parse(exported)
  const shortcuts = manifest.features?.shortcuts ?? []
  const bot = manifest.oauth_config?.scopes?.bot ?? []
  const hasShortcut = shortcuts.some((s) => s.callback_id === createAgentId)
  if (hasShortcut && bot.includes(commandsScope)) return undefined
  return {
    ...manifest,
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
