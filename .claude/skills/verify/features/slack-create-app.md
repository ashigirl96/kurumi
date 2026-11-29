# Slack app の作成の画面

利用者は、Kurumi の設定を埋めた Slack の app の作成の画面を CLI から開く。画面で app を作り、導入し、app-level のトークンを発行して、2 つの値を `credential add --kind slack` で登録する。

## Sub-features

- `create-url` `https://api.slack.com/apps?new_app=1&manifest_json=…` を開き、同じ URL を出力する。
- `create-manifest` manifest に Socket Mode、トークンの自動更新の無効、bot の権限、イベント、スラッシュコマンド、Messages Tab が入る。
- `create-name` app の名前を `--name` で選べ、既定は `Kurumi`。

## How to get to it (user POV)

- `bun kurumi slack create-app [--name <app name>]`

## Driving it with bun kurumi

Preconditions:

- ブラウザを開かないために、`open` を記録だけする偽物に差し替える: `mkdir -p "$RUN/bin"; printf '#!/bin/sh\necho "$1" > "%s/evidence/opened-url"\n' "$RUN" > "$RUN/bin/open"; chmod +x "$RUN/bin/open"`。

- **開く。** `PATH="$RUN/bin:$PATH" bun kurumi slack create-app --name "Kurumi Verify" > "$RUN/evidence/create-app.log"; echo $?`。exit 0。`$RUN/evidence/opened-url` と出力の URL が同じ。
- **中身。** `bun -e "const u=new URL(await Bun.file('$RUN/evidence/opened-url').text()); console.log(JSON.stringify(JSON.parse(u.searchParams.get('manifest_json')),null,2))"`。`display_information.name` が `Kurumi Verify`、`settings.socket_mode_enabled` が `true`、`settings.token_rotation_enabled` が `false`、`oauth_config.scopes.bot` が `chat:write`・`im:history`・`im:read`・`channels:history`・`commands`、`settings.event_subscriptions.bot_events` が `message.im`・`message.channels`、`features.slash_commands` が `/stop` と `/new`、`features.app_home.messages_tab_enabled` が `true`、利用者の権限（`oauth_config.scopes.user`）が無い。
- **既定の名前。** `--name` を外すと `display_information.name` が `Kurumi`。

## Gotchas

- 偽の `open` を `PATH` の先頭に置かないと、利用者のブラウザが開く。
- Slack の画面が manifest を受け付けるかは、本物の画面でしか確かめられない。この手順は URL の中身までを証明する。
