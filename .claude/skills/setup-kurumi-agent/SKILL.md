---
name: setup-kurumi-agent
description: Kurumi の Agent を 1 つ設定する。Agent を作り、共有する Slack MCP の Connection を割り当て、読むだけの道具を許す Rule を入れ、リンクの読み取り・参加時の Access Request・MCP の「今後も許す」を本物の Slack で確かめる。手順は 1 つずつ流し直せる（手元専用）。
disable-model-invocation: true
---

# setup-kurumi-agent

Kurumi Home の資格情報（共有する Slack MCP の Connection `slack-mcp` を含む）は `setup-kurumi` が作る。ここは Agent ごとの設定だけを受け持つ。4 つの手順はどれも単独で流せる。各手順は、完了の状態にすでにあれば何も変えずに終わるので、流し直しても同じ結果になる。

## 前提

- 利用者から、Agent の名前 `<agent>`（小文字・数字・単一のハイフン、例 `work`）と、その Agent が個人用か全員用か（次の節）を受け取る。
- 本番は `kurumi`、開発は `verify-kurumi` の `kcli` で命令を流す。開発の Host は `sh .claude/skills/setup-kurumi/scripts/dev-up.sh <利用者の Slack の user id>` で起こす。
- `kurumi connection list` に `slack-mcp` がある。無ければ `setup-kurumi` の手順 7 を先に流す。
- Slack の操作（DM を送る、チャンネルを作る、bot を招く、返事を待つ）は `real-slack` の手順で行う。環境ごとの値は手元の指示（`~/.claude/repo-local/github.com/ashigirl96/kurumi.md`）にある。

## 個人用の Agent と全員用の Agent

`slack-mcp` は利用者の名義の資格情報で、利用者の Slack の見え方（公開チャンネルの読み取りと検索、利用者としての投稿）を持つ。Rule と Default Decision は、その Agent が動くどの会話のどの発言者にも同じに効く。

- `slack-mcp` などの利用者の資格情報は、個人用の Agent（DM と、利用許可が利用者のみの会話で動く Agent）にだけ割り当てる。
- 全員の部屋で使う Agent（利用許可が全員の会話を持つ Agent）には割り当てない。全員用の Agent では手順 2・3 を飛ばす。
- メッセージのリンクを読む道具は、呼んだ会話の利用許可に関わらず、その Agent の bot が参加しているチャンネルを読む。全員用の Agent の bot は、その部屋の全員に見せてよいチャンネルにだけ招く。

## 1. Agent を作る

`kurumi show` に `agent <agent>` の行と、その下の `slack app:` の行があれば、何もしない。無ければ流す。

```sh
kurumi agent create <agent>
```

- Kurumi Home に Slack の設定トークンが要る（`kurumi slack config show`）。
- 途中で止まったら、同じ命令を流し直す。Slack の app の部分だけを続ける。
- 写し元（既定は `kurumi`）から写すのは、モデル・git の名前とメール・モデルの Assignment だけである。Slack MCP の Assignment と Rule は手順 2・3 で入れる。

完了: 利用者が新しい bot との DM に送ると、bot が返事をする。

## 2. Slack MCP を割り当てる

```sh
kurumi assignment add slack-mcp --agent <agent>
```

`--allow` を付けないので、Default Decision は `ask`（Rule の無い要求は承認を求める）になる。流し直しても、Default Decision が `ask` のまま残り、Rule は消えない。

完了: `kurumi assignment list` に、`<agent>`・`slack-mcp`・`ask` で始まる行がある。

## 3. 読むだけの道具を許す

1. 今の道具の一覧を出す。

   ```sh
   kurumi connection route add slack-mcp --mcp https://mcp.slack.com/mcp
   ```

   `--yes` を付けないと、道具ごとに `tool <名前>	<hash>	<状態>	<説明>` の行を出し、確かめを求めて止まり、何も書かない（端末で問われたら断る）。状態が `changed` か `gone` の道具があれば、定義を受け入れるかを利用者に聞く。受け入れるなら `--yes` を付けて流し直す。定義は Connection に付くので、`slack-mcp` を使う全部の Agent に効く。
2. 説明から、読むだけの道具（読む・検索する・探す）を選ぶ。送る・予約して送る・下書きを作るなど、利用者の名義で書く道具は選ばない。決めた時点（2026-12）では、`slack_read_channel`・`slack_read_thread`・`slack_search_public`・`slack_search_channels` が読むだけの道具だった。一覧にほかの道具があれば、説明から読むだけかを決め、決められなければ利用者に聞く。
3. 今ある Rule を見る。

   ```sh
   kurumi rule list --agent <agent> --connection slack-mcp
   ```

   列は、id・Agent・Connection・decision・method・host・path・出どころ・JSON-RPC の method・道具。選んだ道具のうち、decision が `allow`・JSON-RPC の method が `tools/call`・道具がその名前の行が無いものにだけ足す。同じ行を 2 つ足さない。

   ```sh
   kurumi rule add slack-mcp --agent <agent> --decision allow --rpc tools/call --tool <道具>
   ```

完了: `rule list` に、選んだ道具ごとに許可の行がちょうど 1 つあり、書く道具の許可の行が無い。DM で読むだけの道具を使う頼み（例「`slack_search_channels` で general を探して」）をすると、承認依頼なしで答える。書く道具が承認を求めることは、手順 4 の 3 つ目で確かめる。

## 4. 動きを確かめる

設定は変えない。確かめに作るのは、検証用のチャンネルと投稿だけにする。3 つはどの順でも、1 つだけでも流せる。

1. **画像付きのリンクを読む**: bot が参加している公開か非公開のチャンネルに、文字の入った画像（例: 合言葉を書いた画像）を付けて投稿する。その投稿のリンクを、bot との DM に「このリンクの本文と、画像に書いてあることを答えて」と送る。
   完了: 返事が、投稿の本文と、画像の中の文字（合言葉）を答える。
2. **bot を加えたときの Access Request**: 検証用のチャンネルを新しく作り、`<agent>` の bot を招く。
   完了: 利用者と bot の DM に、そのチャンネルと加えた人（利用者）を出した利用許可の依頼が 1 つ届く。`Deny` で答え、チャンネルをアーカイブする。
3. **書く道具の承認依頼の「今後も許す」**: DM で、書く道具を使う頼み（例「`slack_send_message_draft` で、検証用のチャンネルに test の下書きを作って」）をする。
   完了: DM に承認依頼が届き、「今後も許す」のボタンがある。押して出る画面の「足す Rule」に、その道具の名前の候補が 1 つだけ出る。「戻る」で閉じ、承認依頼は「断る」で答える（書く道具の Rule は足さない）。

全員用の Agent（手順 2・3 を飛ばした Agent）では、1 と 2 だけを確かめる。
