export const slackManifest = (appName: string) => ({
  display_information: { name: appName },
  features: {
    app_home: {
      home_tab_enabled: false,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    },
    bot_user: { display_name: appName, always_online: false },
    slash_commands: [
      { command: '/stop', description: 'Stop the running turn', should_escape: false },
      { command: '/new', description: 'Start a new session', should_escape: false },
    ],
  },
  oauth_config: {
    scopes: { bot: ['chat:write', 'im:history', 'im:read', 'channels:history', 'commands'] },
  },
  settings: {
    event_subscriptions: { bot_events: ['message.im', 'message.channels'] },
    interactivity: { is_enabled: false },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
})

export const createAppUrl = (appName: string) =>
  `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest(appName)))}`
