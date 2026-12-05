---
name: setup-kurumi-agent
description: Kurumi の Agent を 1 つ設定する。Agent を作り、リンクの読み取りと参加時の Access Request を本物の Slack で確かめる。手順は 1 つずつ流し直せる（手元専用）。
disable-model-invocation: true
---

# setup-kurumi-agent

Kurumi Home の資格情報は `setup-kurumi` が作る。ここは Agent ごとの設定だけを受け持つ。2 つの手順はどれも単独で流せる。各手順は、完了の状態にすでにあれば何も変えずに終わるので、流し直しても同じ結果になる。

## 前提

- 利用者から、Agent の名前 `<agent>`（小文字・数字・単一のハイフン、例 `work`）を受け取る。
- 本番は `kurumi`、開発は `verify-kurumi` の `kcli` で命令を流す。開発の Host は `sh .claude/skills/setup-kurumi/scripts/dev-up.sh <利用者の Slack の user id>` で起こす。
- Slack の操作（DM を送る、チャンネルを作る、bot を招く、返事を待つ）は `real-slack` の手順で行う。環境ごとの値は手元の指示（`~/.claude/repo-local/github.com/ashigirl96/kurumi.md`）にある。

メッセージのリンクを読む道具は、利用者のみの会話では、その Agent の bot が参加しているどのチャンネルも読み、全員の会話では、その会話の部屋と、bot が参加している公開チャンネルを読む（非公開チャンネルは読めない）。

## 1. Agent を作る

`kurumi show` に `agent <agent>` の行と、その下の `slack app:` の行があれば、何もしない。無ければ流す。

```sh
kurumi agent create <agent>
```

- Kurumi Home に Slack の設定トークンが要る（`kurumi slack config show`）。
- 途中で止まったら、同じ命令を流し直す。Slack の app の部分だけを続ける。
- 写し元（既定は `kurumi`）から写すのは、モデル・git の名前とメール・モデルの Assignment だけである。

完了: 利用者が新しい bot との DM に送ると、bot が返事をする。

## 2. 動きを確かめる

設定は変えない。確かめに作るのは、検証用のチャンネルと投稿だけにする。2 つはどの順でも、1 つだけでも流せる。

1. **画像付きのリンクを読む**: bot が参加している公開か非公開のチャンネルに、文字の入った画像（例: 合言葉を書いた画像）を付けて投稿する。その投稿のリンクを、bot との DM に「このリンクの本文と、画像に書いてあることを答えて」と送る。
   完了: 返事が、投稿の本文と、画像の中の文字（合言葉）を答える。
2. **bot を加えたときの Access Request**: 検証用のチャンネルを新しく作り、`<agent>` の bot を招く。
   完了: 利用者と bot の DM に、そのチャンネルと加えた人（利用者）を出した利用許可の依頼が 1 つ届く。`Deny` で答え、チャンネルをアーカイブする。
