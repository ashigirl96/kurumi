export const slackManifest = (agent: string, appName: string) => ({
  display_information: { name: appName },
  features: {
    app_home: {
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    },
    bot_user: { display_name: appName, always_online: false },
    // 複数の Agent の app を同じワークスペースに入れても、コマンドの名前がぶつからない。
    slash_commands: [
      {
        command: `/${agent}`,
        description: 'stop: stop the running turn / reset: start a new session',
        usage_hint: 'stop | reset',
        should_escape: false,
      },
    ],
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
        'commands',
      ],
    },
  },
  settings: {
    event_subscriptions: { bot_events: ['message.im', 'message.channels', 'message.groups'] },
    interactivity: { is_enabled: false },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
    // Host は app-level token の更新を持たず、有効にすると後から外せないため。
    app_level_token_rotation_enabled: false,
  },
})

export const createAppUrl = (agent: string, appName: string) =>
  `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest(agent, appName)))}`
