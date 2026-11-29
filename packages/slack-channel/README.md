# @kurumi/slack-channel

Slack の Channel。Socket Mode で受け、Runtime の `receive` に渡し、Runtime の送信メッセージを `chat.postMessage` で投稿する。Mac に外からの受け口は要らない。

## Slack の app に要る設定

- Socket Mode を有効にし、`connections:write` の app-level token（`xapp-`）を作る。
- Bot Token Scopes に `chat:write`、`im:history`、`im:read`、`channels:history` を入れて、bot token（`xoxb-`）を得る。
- Event Subscriptions で bot event の `message.im` と `message.channels` を購読する。リポジトリごとにチャンネルを分けるときは、そのチャンネルに bot を招待する（`/invite @Kurumi`）。
- スラッシュコマンド `/stop` と `/new` を登録する（Socket Mode なので Request URL は何でもよい）。
- App Home の Messages Tab を有効にし、DM を許す。

## API

- `makeSlackDeliver({ botToken, apiBase? })`（`./deliver`）: Runtime の `channels.slack` に渡す配達関数。Runtime を作る前に要る。Markdown を mrkdwn に直し、3000 文字で分けて投稿する。progress は砂時計の絵文字を前に付ける。notice だけは Block Kit で、先頭の投稿に見出しの `context` ブロック、本文に `section` ブロックを付ける（final と progress は `blocks` を付けないので、エージェントの文がホストの知らせに見えることはない）。`unfurl_links` と `unfurl_media` は常に `false`。分けた投稿は、送り直しでは投稿し終えた部分を飛ばして続きから出す（その覚えは配達関数の中にあり、ホストが落ちると消えて重複しうる）。投稿の `fetch` は配達の時間切れで止まる。
- `connectSocketMode({ appToken, userId, receive, log, apiBase?, reconnectDelay?, pingInterval?, pongTimeout? })`（`./socket-mode`）: Runtime を作った後に、その `receive` を渡して繋ぐ。Scope が閉じるまで繋ぎ続け、切れたら繋ぎ直す。`userId` 以外の送り主、bot の投稿、文ではない subtype（`file_share` と `thread_broadcast` 以外）は `receive` に渡さず、`log` に出して ack する。読めない frame は読み捨て、本文の `&amp;` `&lt;` `&gt;` は元の文字に戻して渡す。30 秒ごとに ping を送り、10 秒以内に pong が無ければ閉じて繋ぎ直す。ack は `receive` が成功した後に返す。失敗したら返さず、Slack の送り直しに任せる。

## 試験

```sh
bun test ./packages/slack-channel
```

loopback の偽 Slack（`src/testing.ts`）に繋ぐので、ネットワークも token も要らない。
