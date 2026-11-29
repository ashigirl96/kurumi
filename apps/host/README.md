# @kurumi/host

Kurumi の Host Application。Mac の上で常駐し、Slack から届いた文をエージェントに渡す。ここでは、常駐させるまでの準備と運用の手順を書く。

## 1. Slack の app を作る

[`packages/slack-channel/README.md`](../../packages/slack-channel/README.md) の手順で app を作り、app-level のトークン（`xapp-`）と bot のトークン（`xoxb-`）を控える。

## 2. 1Password に秘密を置く

1. Kurumi 専用の保管庫を作る。ほかの保管庫の項目は入れない。
2. 保管庫の読み取りだけを持つ Service Account を作り、トークンを控える。
3. 保管庫に次の 4 つの項目を作り、それぞれの `op://` の参照を控える。
   - モデルのトークン（Claude Code のトークン）
   - GitHub の PAT
   - Slack の app-level のトークン
   - Slack の bot のトークン
4. GitHub の PAT は Kurumi 専用の Fine-grained PAT にする。対象は検証用などの非公開リポジトリだけに絞り、権限は `Contents`（読み書き）、`Pull requests`（読み書き）、`Issues`（読み書き）、`Metadata`（読み取り）だけにする。`Workflows` と `Secrets` は付けない。

## 3. 鍵束に Service Account のトークンを登録する

`security add-generic-password -w` を端末から使うと、値が 128 バイトで切れる。`security -i` に標準入力から渡す。

```sh
printf 'add-generic-password -U -s kurumi -a op-service-account -w %s\n' "$(pbpaste)" | security -i
```

登録後、`security find-generic-password -s kurumi -a op-service-account -w | wc -c` が 128 より大きいことを確かめる。128 以下なら切れている。起動時にも 128 文字以下は切れた値とみなして止まる。

## 4. イメージを build する

```sh
docker build -t kurumi-agent:sdk-0.3.332-r2 packages/agent-runtime/container
```

タグは `packages/agent-runtime/src/sandbox.ts` の `agentImage` で決まる。ホストは起動時にこのタグのイメージがあるかを確かめる。

## 5. `~/.kurumi/config.json` を書く

`KURUMI_HOME` を設定すると、`~/.kurumi` の代わりにそのディレクトリを使う。`agent.instructionsPath` は、相対 path なら `~/.kurumi` からの相対で読む。ファイルは起動時に読み、システムプロンプトの末尾に足す。

```json
{
  "agent": { "name": "kurumi", "instructionsPath": "agents/kurumi.md" },
  "slackUserId": "U0123456789",
  "secrets": {
    "modelToken": "op://<保管庫の id>/<項目の id>/claude-code-token",
    "githubPat": "op://<保管庫の id>/<項目の id>/token",
    "slackAppToken": "op://<保管庫の id>/<項目の id>/socket-mode-xapp-token",
    "slackBotToken": "op://<保管庫の id>/<項目の id>/bot-xoxb-token"
  },
  "git": { "name": "Kurumi", "email": "<コミットに使うメールアドレス>" },
  "model": "省略できる。モデル名"
}
```

DB、作業場所、私設 CA、ログは、すべて `~/.kurumi` の下に置く。

本番を動かしたまま開発用の Kurumi を起こすときは、`KURUMI_HOME` を別のフォルダにし、そこに `config.json` を置く。コンテナの名札と中継の名前は `KURUMI_HOME` ごとに分かれるので、起動時の掃除はほかの Kurumi のターンを消さない。Slack の app は開発用に別に作り、その 2 つのトークンを開発用の `config.json` に書く。同じ app のトークンを使うと、Slack は届いたメッセージを本番と開発の接続に振り分ける。

```sh
KURUMI_HOME=~/.kurumi-dev bun apps/host/src/main.ts
```

| 内容 | path |
| --- | --- |
| DB | `~/.kurumi/kurumi.db` |
| 作業場所 | `~/.kurumi/data/` |
| 私設 CA | `~/.kurumi/ca/` |
| ログ | `~/.kurumi/logs/` |

## 6. LaunchAgent を入れる

```sh
sh apps/host/scripts/install-launch-agent.sh
```

導入時に解決した `bun` の絶対 path で `apps/host/src/main.ts` を起動する plist を `~/Library/LaunchAgents/dev.kurumi.host.plist` に書き、`launchctl bootstrap` で登録する。ログイン時に起動し、終了したら再起動する。停止は launchd の既定（SIGTERM を送り、20 秒で SIGKILL）に任せる。

外すときは次を流す。

```sh
sh apps/host/scripts/uninstall-launch-agent.sh
```

## 起動の順序

DB の排他の lock、設定、鍵束、1Password、Docker、イメージ、私設 CA の順に確認し、通ったらゲートウェイ、中継、Runtime（掃除と復旧を含む）、Slack の受信を起こす。SIGTERM と SIGINT では、実行中のターンを閉じ、コンテナと中継を片付けて 0 で止まる。1Password を読めないときは、イメージが無くても 15 で止まる。

## ログ

`~/.kurumi/logs/host.log`（標準出力と標準エラーの両方）を読む。起動前の確認に落ちると、何が欠けたかが 1 行で出る。

## 終了コード

0 以外の終了は launchd が再起動するので、環境が整うまで再試行される。

| コード | 意味 |
| --- | --- |
| 10 | 別の Kurumi が DB の排他の lock を持っている |
| 11 | `config.json` か指示のファイルを読めない、または中身が不正 |
| 12 | Docker が動いていない |
| 13 | `agentImage` のイメージがない |
| 14 | 鍵束から Service Account のトークンを読めない、または切れている |
| 15 | 1Password の項目を読めない |
| 16 | 私設 CA を用意できない |
| 17 | 中継を確認できない |

コードの表は `src/exit-codes.ts` の `exitCodes` にある。
