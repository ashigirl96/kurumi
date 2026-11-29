# @kurumi/host

Kurumi の Host Application。Mac の上で常駐し、Slack から届いた文をエージェントに渡す。ここでは、常駐させるまでの準備と運用の手順を書く。

1 つのホストは 1 つの Instance（インスタンス）として動く。本番も開発も同じ扱いで、別々の Instance なら同時にいくつも動かせる。用語は [`GLOSSARY.md`](../../GLOSSARY.md) にある。

`kurumi` の CLI は、リポジトリの root から `bun run kurumi <command>` で流す。`KURUMI_HOME` を設定すると、`~/.kurumi` の代わりにそのディレクトリを使う。

## 1. 資格情報を登録する

Credential（資格情報）は、名前と種類のひと組である。種類は `model`（Claude Code のトークン）、`github`（GitHub の PAT）、`slack`（app-level のトークンと bot のトークンの組）の 3 つ。名前・種類・登録日・期限は台帳 `~/.kurumi/credentials.json` に、値は macOS のログイン鍵束（service `kurumi`）に置く。台帳に値は入らない。

```sh
bun run kurumi credential add claude --kind model --expires 2027-01-31
bun run kurumi credential add gh --kind github --expires 2027-02-26
bun run kurumi credential list
```

値は端末では画面に出ない入力で尋ねる。端末でなければ、標準入力の行から読む（Slack は app-level のトークン、bot のトークンの順に 2 行）。値の頭は、model が `sk-ant-oat`、github が `github_pat_`、Slack の app-level が `xapp-`、bot が `xoxb-` でなければ拒む。

- `credential list` は、名前・種類・登録日・更新日・期限・状態を出す。状態は、鍵束に値があれば `ok`、無ければ `missing`。値は出さない。
- `credential replace <name>` は、値を作り直したときに使う。`credential remove <name>` は、どの Instance にも割り当てていない資格情報を消す。
- GitHub の PAT は Kurumi 専用の Fine-grained PAT にする。対象は検証用などの非公開リポジトリだけに絞り、権限は `Contents`（読み書き）、`Pull requests`（読み書き）、`Issues`（読み書き）、`Metadata`（読み取り）だけにする。`Workflows` と `Secrets` は付けない。
- Slack の資格情報は、登録のときに `auth.test`（bot のトークン）と `apps.connections.open`（app-level のトークン）を呼んで確かめ、app の目印（team_id と bot_id）を台帳に書く。返った接続の URL には繋がない。同じ app は 2 つの名前で登録できない。

## 2. Slack の app を作る

```sh
bun run kurumi slack create-app --name "Kurumi"
```

Slack の作成の画面が、Kurumi の設定（Socket Mode、bot の権限、イベント、スラッシュコマンド `/stop` と `/new`、App Home の Messages Tab）を埋めた状態でブラウザに開く。開く URL は標準出力にも出る。設定の中身は `src/slack-app.ts` の `slackManifest` にある。

1. 画面の内容を確かめて app を作り、`Install to Workspace` で導入する。
2. `OAuth & Permissions` の `Bot User OAuth Token`（`xoxb-`）を控える。
3. `Basic Information` の `App-Level Tokens` で、`connections:write` の権限を付けたトークン（`xapp-`）を発行して控える。
4. 2 つの値を、`slack` の資格情報として登録する。

```sh
bun run kurumi credential add slack-prod --kind slack
```

Slack の Free プランで作れる app は 10 個までである。開発用の app は 1 つ作って使い回し、同時に動かす Instance に 1 つずつ割り当てる。同じ app に Socket Mode の接続が 2 つあると、Slack は届いたメッセージを振り分けるので、本番が受けるはずのメッセージが別の Instance に消える。そのため、同じ app を割り当てた 2 つ目の Instance は終了コード 15 で止まる。

## 3. イメージを build する

```sh
docker build -t kurumi-agent:sdk-0.3.332-r2 packages/agent-runtime/container
```

タグは `packages/agent-runtime/src/sandbox.ts` の `agentImage` で決まる。ホストは起動時にこのタグのイメージがあるかを確かめる。

## 4. Instance を作る

Instance の名前は、小文字・数字・単一のハイフンで書く（例 `prod`、`dev`）。

```sh
bun run kurumi instance create prod
bun run kurumi agent set prod \
  --model <モデル名> \
  --git-name Kurumi --git-email <コミットに使うメールアドレス> \
  --model-credential claude --github-credential gh
bun run kurumi slack connect prod --app slack-prod --user <Slack の利用者の id>
bun run kurumi instance show prod
```

- `instance create` は、`~/.kurumi/instances/prod/` に DB・私設 CA の置き場所・ログの置き場所と、既定の Agent `kurumi` の置き場所を作る。`--from <instance>` を付けると、別の Instance の Agent の設定・割り当て・指示のファイルを写す（Slack の接続・作業場所・Session は写さない）。
- Agent の指示は `instances/prod/agents/kurumi/instructions.md` に書く。起動時に読み、システムプロンプトの末尾に足す。
- `--model` は省ける。省くと Claude Code の既定のモデルを使う。git の名前とメールアドレス、2 つの割り当て、Slack の接続が無いと、ホストは終了コード 11 で止まる。
- 割り当てられるのは、台帳にある名前で、種類が合う資格情報だけである。
- `instance list` は Instance の名前と `running`・`stopped` を出す。`instance remove <name>` は、止まっている Instance の置き場所を消す。

## 5. 起動する

```sh
bun apps/host/src/main.ts --instance prod
```

常駐させるときは LaunchAgent を入れる。

```sh
sh apps/host/scripts/install-launch-agent.sh prod
```

導入時に解決した `bun` の絶対 path で `apps/host/src/main.ts --instance prod` を起動する plist を `~/Library/LaunchAgents/dev.kurumi.host.prod.plist` に書き、`launchctl bootstrap` で登録する。ログイン時に起動し、終了したら再起動する。停止は launchd の既定（SIGTERM を送り、20 秒で SIGKILL）に任せる。外すときは次を流す。

```sh
sh apps/host/scripts/uninstall-launch-agent.sh prod
```

## 起動の順序

1. macOS であることと、Instance の名前の規則
2. `instances/<instance>/host.lock`（置き場所が無ければ 11、ほかのホストが持っていれば 10）
3. Instance の DB
4. Instance と Agent の設定
5. 台帳（割り当てた資格情報が無い、種類が合わない）
6. `locks/slack-<team_id>-<bot_id>.lock`（Slack の app が別の Instance に使われていれば 15）
7. 鍵束から 3 つの値（model、github、slack）を並列に読む。それぞれ 5 秒で打ち切る
8. Docker、イメージ、私設 CA
9. ゲートウェイ、中継、Runtime（掃除と復旧を含む）、Slack の受信

ロックの fd は閉じずにホストが持ち続け、プロセスが終わればカーネルが手放す。`kill -9` の直後でも、同じ Instance や同じ Slack の app をすぐに起こせる。SIGTERM と SIGINT では、実行中のターンを閉じ、コンテナと中継を片付けて 0 で止まる。

## ログ

`~/.kurumi/instances/<instance>/logs/host.log`（標準出力と標準エラーの両方）を読む。起動前の確認に落ちると、何が欠けたかが 1 行で出る。

## 終了コード

0 以外の終了は launchd が再起動するので、環境が整うまで再試行される。

| コード | 意味 |
| --- | --- |
| 10 | 同じ Instance の別のホストが `host.lock` を持っている |
| 11 | Instance がない、Instance か Agent の設定が足りないか不正（Agent が 0 か 2 つ以上、モデルか git の名前かメールが無い、モデルか GitHub の割り当てが無い、Slack の接続が無い）、指示のファイルを読めない、macOS ではない |
| 12 | Docker が動いていない |
| 13 | `agentImage` のイメージがない |
| 14 | 割り当てた資格情報が台帳に無い、種類が合わない、または鍵束から値を読めない（値が無い、5 秒で返らない）。資格情報の名前を出す |
| 15 | 割り当てた Slack の app を、別の Instance が使っている。資格情報の名前を出す |
| 16 | 私設 CA を用意できない |
| 17 | 中継を確認できない |

コードの表は `src/exit-codes.ts` の `exitCodes` にある。

## 置き場所

| 内容 | path |
| --- | --- |
| 台帳 | `~/.kurumi/credentials.json` |
| Slack の app のロック | `~/.kurumi/locks/slack-<team_id>-<bot_id>.lock` |
| ホストのロック | `~/.kurumi/instances/<instance>/host.lock` |
| DB | `~/.kurumi/instances/<instance>/kurumi.db` |
| 私設 CA | `~/.kurumi/instances/<instance>/ca/` |
| ログ | `~/.kurumi/instances/<instance>/logs/` |
| 指示のファイル | `~/.kurumi/instances/<instance>/agents/<agent>/instructions.md` |
| 作業場所 | `~/.kurumi/instances/<instance>/agents/<agent>/workspaces/` |
| Session のファイル | `~/.kurumi/instances/<instance>/agents/<agent>/sessions/<id>/cfg` |

## 移行の手順

`config.json` と 1Password で動いていた本番を、Instance `prod` に移す。

1. 本番を止める。`sh apps/host/scripts/uninstall-launch-agent.sh`（旧版の label `dev.kurumi.host` を外す。旧版の script が残っていなければ、`launchctl bootout gui/$(id -u)/dev.kurumi.host` と `~/Library/LaunchAgents/dev.kurumi.host.plist` の削除で外す）。
2. `bun run kurumi instance create prod` で置き場所を作り、できた `kurumi.db` と `kurumi.db-wal`・`kurumi.db-shm` を消して、旧い DB・私設 CA・ログを `~/.kurumi/instances/prod/` に移す（`kurumi.db`、`ca/`、`logs/`）。DB は、次に開くときに表が新しい形へ移り、`agent set` が Agent `kurumi` の行を足す。
3. `~/.kurumi/data/workspaces/kurumi/` を `~/.kurumi/instances/prod/agents/kurumi/workspaces/` に移す。`~/.kurumi/data/sessions/` は移さずに捨ててよい。
4. 指示のファイル（旧 `config.json` の `agent.instructionsPath`）を `~/.kurumi/instances/prod/agents/kurumi/instructions.md` に移す。
5. CLI で資格情報を登録し、割り当てる（上の「1.」と「4.」）。Slack の app は、これまでの app の 2 つの値を `slack` の資格情報として登録すれば、そのまま使える。モデル名と git の名前・メールアドレスは旧 `config.json` の値を `agent set` に渡す。
6. `sh apps/host/scripts/install-launch-agent.sh prod` で LaunchAgent を入れ直す。
7. 新しい本番が 1 日動いてから、1Password の保管庫と Service Account を消す。

`~/.kurumi/config.json` と鍵束の `kurumi/op-service-account` は、7 の後に消してよい。

## 本物での確認の手順

試験は偽の Slack と偽の鍵束で動くので、次は本物でしか確かめられない。`kurumi-sandbox` のような検証用の非公開リポジトリを使う。

1. 資格情報の登録と一覧: `credential add` で 3 種類を登録し、`credential list` が `ok` を出すこと。鍵束アクセスの許可の画面が出たら許可する。
2. 本番の Instance の起動と 1 往復: `prod` を起動し、Slack の DM に文を送って返事が届くこと。ログに `startup check failed` が出ていないこと。
3. 開発の Instance を並べて起動: 別の Slack の app を `slack` の資格情報として登録し、`dev` を作って割り当て、`prod` を動かしたまま起動する。`dev` の app に DM を送って、`dev` だけが返事をし、`prod` のターンが消えないこと。
4. 同じ Slack の app を 2 つの Instance に割り当てる: `dev` の接続を `prod` と同じ app にして起動し、終了コード 15 で止まり、`prod` が受信を続けること。
5. `kill -9` からの再起動: `prod` のホストの process を `kill -9` し、すぐに同じ Instance を起動できること。
