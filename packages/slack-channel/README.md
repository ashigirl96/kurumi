# @kurumi/slack-channel

Slack の Channel。Socket Mode で受け、Runtime の `receive` に渡し、Runtime の送信メッセージを `chat.postMessage` で投稿する。Mac に外からの受け口は要らない。

## Slack の app を作る

app は Agent ごとに作る。`bun run kurumi slack create-app --agent <agent>` が、その Agent の設定（Socket Mode、bot の権限 `chat:write`・`im:history`・`im:read`・`channels:history`・`groups:history`・`channels:read`・`groups:read`・`users:read`・`assistant:write`・`files:read`・`files:write`、user の権限に Slack の公式 MCP が使う `search:read.public`・`channels:history`・`chat:write`（`files:read` は与えない）、イベント `message.im`・`message.channels`・`message.groups`・`agent_session_stopped`、承認のボタンとモーダルに要る Interactivity、App Home の Messages Tab）を埋めた作成の画面を開く。`channels:join` と `channels:manage` は与えない。設定の中身は `src/channel.ts` にある。設定トークンを Kurumi Home に置いていれば、導入と app-level のトークンの受け取りと資格情報の登録まで、API で行う。置いていなければ、導入と app-level のトークン（`connections:write`）の発行、資格情報の登録は [`apps/host/README.md`](../../apps/host/README.md) の手順で行う。Agent を会話に参加させるときは、その会話に Agent の bot を招待する（`/invite @<app>`）。

## API

トークンの引数（`botToken`・`appToken`）は値ではなく、使うたびに読む `Token`（`Effect<string, Error>`）である。置き換えた値は次の呼び出しから効く。

- `makeSlackDeliver({ botToken, apiBase? })`（`./deliver`）: 1 つの app の bot で送る配達関数。Host は送信の行の Agent で、その Agent の app の配達関数を選ぶ。bot が外された会話への投稿（`not_in_channel`）は `Undeliverable` で失敗し、Runtime は送り直さずに `failed` で終える。Runtime を作る前に要る。Markdown を mrkdwn に直し、3000 文字で分けて投稿する。progress は砂時計の絵文字を前に付ける。notice だけは Block Kit で、先頭の投稿に見出しの `context` ブロック、本文に `section` ブロックを付ける（final と progress は `blocks` を付けないので、エージェントの文がホストの知らせに見えることはない）。`unfurl_links` と `unfurl_media` は常に `false`。分けた投稿は、送り直しでは投稿し終えた部分を飛ばして続きから出す（その覚えは配達関数の中にあり、ホストが落ちると消えて重複しうる）。スレッドの会話の送信メッセージ（`threadRoot` を持つもの）は、分けた投稿のすべてに `thread_ts` を付けて、そのスレッドへ出す。成功すると、投稿した発言の `ts` を分けた部分の順に返し、Runtime が部分ごとに `outbound_posts` に残す。続きから出したときも、先に投稿した部分の `ts` を含めて返す。投稿の `fetch` は配達の時間切れで止まる。
- `makeSlackFetchAttachment({ botToken, apiBase?, allowUrl? })`（`./attachment`）: 受信の添付ファイルの取り込み口。`files.info` で URL を取り直し、ボットのトークンを付けて取る。トークンを付けるのは https の `files.slack.com` だけで、転送は 1 つずつ確かめ、外れたら止める（`allowUrl` は https で待てない偽の Slack の試験用）。上限は流しながら数え、取れないと分かったものは `AttachmentUnavailable` で理由を返す。送信の添付は `makeSlackDeliver` が、本文の投稿の後に `files.getUploadURLExternal`・upload_url への POST・`files.completeUploadExternal` の 3 段で、会話（スレッドなら根）へ上げる。上げ終えた数は送信メッセージごとに覚え、送り直しで重ねない。`missing_scope` も `not_in_channel` と同じく `Undeliverable` で終える。
- `connectSocketMode({ appToken, botToken, botUserId, userId, agent, receive, stop, interact?, log, apiBase?, reconnectDelay?, pingInterval?, pongTimeout? })`（`./socket-mode`）: Runtime を作った後に、その `receive` を渡して繋ぐ。app ごとに 1 つ繋ぎ、受信はその app の `agent` の受信になる。Scope が閉じるまで繋ぎ続け、切れたら繋ぎ直す。受信には、DM（`channel_type` が `im`）かチャンネルか、送り手が `userId` か、本文が `botUserId` へのメンションを含むかを入れ、スレッドへの返信（イベント直下の `thread_ts` があり、`ts` と違うときだけ。`parent_user_id` は見ない）にはスレッドの根の `thread_ts` を `threadRoot` として入れ、誰の発言で動くかは Runtime が利用許可で決める。すべての受信で、`botToken` で `users.info` と `conversations.info` を引き、送り手と会話の名前を入れる（引けなければ id のまま。引けた名前は、Host のプロセスが動く間、覚えて引き直さない。繋ぎ直しでは消えず、Host の再起動で消える）。スレッドの中でメンションを含む受信（チャンネルだけ）には `earlierInThread` を付ける。Runtime がそのスレッドに初めて加わると決めたときにだけ走り、`conversations.replies` の最初の 200 件から、根からその受信の手前までの人の発言を古い順に返す（読めなければ空）。bot の投稿と、文ではない subtype（`file_share` と `thread_broadcast` 以外）は `receive` に渡さず、`log` に出して ack する。読めない frame は読み捨て、本文の `&amp;` `&lt;` `&gt;` は元の文字に戻して渡す。30 秒ごとに ping を送り、10 秒以内に pong が無ければ閉じて繋ぎ直す。ack は `receive` が成功した後に返す。失敗したら返さず、Slack の送り直しに任せる。`interact(interaction, redeliver)` は承認と利用許可の依頼のボタンの押下とモーダルの確定（`interactive` の封筒）を受ける。押下は先に ack し、確定は `interact` の答え（`errors` があればモーダルを閉じない）で ack する。`redeliver(input)` は、残していた受信を `receive` と同じ道（スレッドのメンションへの `earlierInThread` の付与を含む）にもう一度流す。`interact` が無ければ、操作を受けても何もしない。
- `makeSlackApprovals({ userId, botToken, origin, answer, rules?, log, apiBase? })`（`./approval`）: Credential Gateway の Approval Request（承認依頼）を、利用者と Agent の app の DM に出す。元の会話には待っていることだけを出し、path・クエリ・本文はモーダル（履歴に残らない）でだけ見せる。`rules` を渡すと、今後も許す Rule の候補を Host が作ってモーダルに出し、確定した候補がまだ通るときだけ足す。
- `makeSlackAccessRequests({ userId, botToken, store, log, apiBase? })`（`./access-request`）: Access Request（利用許可の依頼）を、利用者と Agent の app の DM に出す（`announce(agent)`）。DM に出せていない待ちの依頼を 1 通ずつ出し、出し直しても同じ依頼を指す。ボタンの押下（`press(interaction, agent, redeliver)`）は利用者だけが答えられ、待っている依頼にだけ答えを書き、許したら `redeliver` で受信を流し直して、DM を結果の文に書き換える。失敗したらボタンを残して失敗の一言を足す。出す処理と押下は 1 本ずつ流す。ボタンの `action_id` は `access:` で始まる。

## 試験

```sh
bun test ./packages/slack-channel
```

loopback の偽 Slack（`src/testing.ts`）に繋ぐので、ネットワークも token も要らない。
