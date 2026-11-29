# @kurumi/slack-channel

Slack の Channel。Socket Mode で受け、Runtime の `receive` に渡し、Runtime の送信メッセージを `chat.postMessage` で投稿する。Mac に外からの受け口は要らない。

## Slack の app に要る設定

- Socket Mode を有効にし、`connections:write` の app-level token（`xapp-`）を作る。
- Bot Token Scopes に `chat:write`、`im:history`、`im:read` を入れて、bot token（`xoxb-`）を得る。
- Event Subscriptions で bot event の `message.im` を購読する。
- スラッシュコマンド `/stop` と `/new` を登録する（Socket Mode なので Request URL は何でもよい）。
- App Home の Messages Tab を有効にし、DM を許す。

## API

- `makeSlackDeliver({ botToken, apiBase? })`（`./deliver`）: Runtime の `channels.slack` に渡す配達関数。Runtime を作る前に要る。Markdown を mrkdwn に直し、3000 文字で分けて投稿する。progress は砂時計の絵文字を前に付ける。notice だけは Block Kit で、先頭の投稿に見出しの `context` ブロック、本文に `section` ブロックを付ける（final と progress は `blocks` を付けないので、エージェントの文がホストの知らせに見えることはない）。`unfurl_links` と `unfurl_media` は常に `false`。
- `connectSocketMode({ appToken, userId, receive, log, apiBase?, reconnectDelay? })`（`./socket-mode`）: Runtime を作った後に、その `receive` を渡して繋ぐ。Scope が閉じるまで繋ぎ続け、切れたら繋ぎ直す。`userId` 以外の送り主と bot の投稿は `receive` に渡さず、`log` に出して ack する。読めない frame は読み捨て、本文の `&amp;` `&lt;` `&gt;` は元の文字に戻して渡す。ack は `receive` が成功した後に返す。失敗したら返さず、Slack の送り直しに任せる。

## 試験

```sh
bun test ./packages/slack-channel
```

loopback の偽 Slack（`src/testing.ts`）に繋ぐので、ネットワークも token も要らない。
