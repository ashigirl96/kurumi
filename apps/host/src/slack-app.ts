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
