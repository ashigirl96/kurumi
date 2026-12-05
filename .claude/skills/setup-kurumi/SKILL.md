---
name: setup-kurumi
description: Kurumi Home の資格情報を作る・作り直す・消す。Slack の app、GitHub の PAT、Google の OAuth Client、Claude Code のトークンを提供元で作り、1Password の保管庫 Kurumi に入れ、Kurumi Home の Connection にする。Agent で共有する Slack MCP の Connection `slack-mcp` もここで作る。Agent ごとの設定は setup-kurumi-agent（手元専用）。
disable-model-invocation: true
---

# setup-kurumi

値は **提供元 → 保管庫 `Kurumi` → 標準入力 → Connection** の順にだけ流れる。

- 値を受け取るのは `scripts/` の部品だけで、部品は値を 0600 の file か変数に置き、出力には id・種類・成否だけを出す。値が出ている画面で画面写しを撮るのは、部品が `about:blank` に移った後だけにする。
- 値を読んだ画面は、すぐ離れる（部品がそうする）。利用者の Brave の 1Password の拡張が保存を勧めてきたら、× で閉じる（個人の保管庫に写しを作らない）。
- 保管庫は `kurumi-op` で読み書きする。`kurumi-op` が届くのは保管庫 `Kurumi` だけである。

## 前提

- `kurumi-op vault list` が `Kurumi` を出す。
- `browser-harness` の Skill の 1 に従って Brave に繋がり、`sh scripts/bh/run.sh scripts/bh/open.py`（`PROFILE=<プロファイル>`）で作業のタブを 1 枚開いている。以下の `bh/*.py` は全部 `sh scripts/bh/run.sh scripts/bh/<名前>.py` で流し、環境変数で引数を渡す。
- `gcloud auth list` の有効なアカウントが、Google の Client を使うアカウントである。
- 環境ごとの値（Kurumi Home、Slack の workspace と team id、プロファイル、Google のアカウント、利用者の Slack の user id）は、手元の指示（`~/.claude/repo-local/github.com/ashigirl96/kurumi.md`）にある。

項目の名前は `<環境>-<サービス>-<相手>`、tag は `env/<環境>` にする（例 `prod-slack-app-fire`、`dev-claude-code`）。同じ題名の 2 つ目は `vault-put.sh` が断る。作り直すときは、先に古い項目を消す。

## 作る

`<env>` は `prod` か `dev`。1〜5 はどの順でもよく、6 はその後、7 は 6 の後。Agent を足す・Agent に Slack MCP を使わせるのは `setup-kurumi-agent` で行う。

### 1. Claude Code のトークン（人）

利用者が自分の端末で `claude setup-token` を流し、出たトークンを `sh .claude/skills/setup-kurumi/scripts/vault-put.sh <env>-claude-code env/<env> token` に貼る（端末なら画面に出ない入力になる。`!` では端末が無い）。

完了: `kurumi-op item get <env>-claude-code --vault Kurumi` の欄 `token` の値が `sk-ant-oat` で始まる（`jq` で頭だけを比べる）。

### 2. GitHub の Fine-grained PAT

1. `bh/github-pat.py`（`NAME=kurumi-<env> REPO=<owner>/<repo> OUT=/dev/null`）が作成の画面を埋めて「Generate token」を押す。期限 365 日、repo 1 つ、Contents・Pull requests・Issues は読み書き、Metadata は読み取り。確認の画面の要約が合っていれば、その「Generate token」も押す。GitHub がパスワードの再確認（Confirm access）を出したら、そこだけ利用者が Brave で済ませる。
2. `bh/github-pat.py`（`STEP=capture`、`OUT=<0700 の dir>/token`）が値を読む。
3. `scripts/github-store.sh <env>-github-pat env/<env> <owner>/<repo> <dir>/token`。

完了: `github-store.sh` が `github ok: <login>, push to <repo>` を出して項目を作る。

### 3. Slack の設定のトークン（workspace ごとに 1 回）

`bh/slack-config-token.py`（`WORKSPACE=<名前> TEAM=<team id> ITEM=<env>-slack-config-<workspace> TAG=env/<env>`）。12 時間で切れるが、`slack-manifest.sh` が refresh token で作り直して保管庫を書き換えるので、作り直しは要らない。

完了: 保管庫に `access-token`・`refresh-token`・`team-id` を持つ項目ができる。

### 4. Slack の app（Kurumi の bot）

1. `scripts/slack-manifest.sh <設定の項目> validate <表示名>`、通れば `create <表示名>`。manifest は `packages/slack-channel/src/channel.ts` の `slackManifest` で、Slack の公式 MCP の利用者の scope と戻り先 `http://127.0.0.1:53682/callback` も載せ、「Enable Slack MCP Server」も On にする（`settings.is_mcp_enabled`）。出た `app_id` を控える。表示名は本番 `kurumi`、開発 `kurumi-dev`。
2. `scripts/slack-manifest.sh <設定の項目> install <app id> <0700 の dir>` が `apps.developerInstall`（Slack CLI が使う、文書に無い API）で導入し、bot のトークンを `<dir>/bot`、`connections:write` の app-level のトークンを `<dir>/app` に 0600 で書く。bot の scope は Slack に出させた app の manifest から取る。同じ app に流し直しても bot のトークンは変わらない。
3. 任意: `scripts/slack-manifest.sh <設定の項目> icon <app id> <512×512 の png>`（`apps.icon.set`、これも文書に無い API）。断られても Agent の作成は止めない。
4. `scripts/slack-store.sh <env>-slack-app-<workspace> env/<env> <app id> <dir>`。

完了: `slack-store.sh` が `slack ok: team <team id>, bot user <id>` を出して項目を作る。

`install` か `icon` が `unknown_method` などで断られたら、エラーの名前を出して止める。代わりの手順は、`https://api.slack.com/apps/<app id>/install-on-team` で利用者が導入し、Basic Information で `connections:write` の app-level のトークンを作って、`<dir>/bot` と `<dir>/app` に置くこと。

### 5. Google の OAuth Client（Personal mode）

Personal mode の Client は、作ったアカウントだけが認可でき、同意の画面の設定・審査・7 日の期限が無い。Client を作る API は無い（`gcloud iam oauth-clients` は別物）。

1. `bh/google-personal-client.py`（`ACCOUNT=<アカウント> NAME=kurumi-<env>`）が Client を作る。Personal mode は project `personal-mode-app` を自分で作る。ポリシーへの同意のチェックは、利用者が任せている。
2. `gcloud projects list --filter=name:personal-mode-app` で project の番号を得て、`scripts/google-project.sh <番号> kurumi-<env>` で名前を直し、Gmail と Calendar の API を有効にする。
3. Client の ID を一覧の画面（`console.cloud.google.com/auth/clients?project=<id>`）から得る。作成直後の画面からは秘密を取らない（ID の形の文字列が複数並ぶ）。`bh/google-add-secret.py`（`ACCOUNT PROJECT CLIENT OUT=<dir>`）で秘密を足して受け取り、`bh/google-drop-secret.py`（`LAST4=<作成時の秘密の末尾 4 文字>`）で作成時の秘密を無効にして消す。
4. `scripts/google-store.sh <env>-google-oauth-client env/<env> <client id> <project id> <アカウント> <dir>/client-secret`。

完了: 詳細の画面の秘密が 1 つだけで、その末尾 4 文字が保管庫の `client-secret` の末尾と同じ。

秘密を失ったときも 3 と 4 で取り直す。

### 6. Kurumi Home に入れる

開発: `scripts/dev-up.sh <利用者の Slack の user id>` が保管庫の値で `verify-kurumi` の `up.sh --slack real --github real` を流す（最後の行の `RUN=` を控える）。

本番: 値を標準入力で渡す。

```sh
kurumi-op read op://Kurumi/prod-claude-code/token | kurumi connection add claude --from anthropic --yes
kurumi-op read op://Kurumi/prod-github-pat/token | kurumi connection add gh --from github --yes
{ kurumi-op read op://Kurumi/prod-slack-app-<workspace>/app-token; kurumi-op read op://Kurumi/prod-slack-app-<workspace>/bot-token; } |
  kurumi connection add slack --from slack-app --yes
kurumi assignment add claude --agent kurumi --cli --allow
kurumi assignment add gh --agent kurumi --cli --allow
kurumi agent set --slack-app slack
kurumi set --slack-user <その workspace の利用者の Slack の user id>
kurumi launch-agent install
```

古い Slack の Connection が残っていれば、付け替えた後に `kurumi connection remove <古い名前>` で消す。Slack の利用者（`set --slack-user`）は workspace ごとに違い、DM の許可はその利用者にだけ効く。動いている Host にも、次の受信から効く。利用者の id は、DM に 1 度送ってから、bot のトークンで `conversations.history` を引くと分かる。

Google（開発は `KURUMI_CLI`・`KURUMI_HOME`・`KURUMI_USER_HOME` を付ける。使い方は script の頭）:

1. `scripts/oauth-connect.sh start google <env>-google-oauth-client google gmail https://www.googleapis.com/auth/gmail.readonly 53682 <dir> gmail.googleapis.com`
2. `bh/google-consent.py`（`URL_FILE=<dir>/url ACCOUNT=<アカウント>`）が許可を押す。
3. `scripts/oauth-connect.sh wait <dir>`。

完了: Slack は `host.log` に `slack-app`（新しい bot user）と `connected` が出て、DM に返事が来る。Google は `wait` が `connected gmail` を出し、更新用の値が無いという警告が無い。

### 7. 共有する Slack MCP の Connection

Slack の公式 MCP の Connection と OAuth Client を、Kurumi Home に 1 つずつ、どちらも `slack-mcp` の名前で作る。OAuth Client は既定の Agent `kurumi` の Slack の app（手順 4 の app）の値を使う。この Agent は消せないので、ほかの Agent を消しても `slack-mcp` のトークンは効き続ける。どの Agent にも、ここでは割り当てない。

開発は、`kurumi` の命令を `verify-kurumi` の `kcli` に、script には `KURUMI_CLI`・`KURUMI_HOME`・`KURUMI_USER_HOME` を付ける。各小手順は、完了の状態にすでにあれば飛ばす。

1. 既定の Agent の app の manifest を当て直す: `scripts/slack-manifest.sh <設定の項目> update <app id>`。表示名は今のまま、`slackManifest` の中身（Slack の公式 MCP の利用者の scope と戻り先、「Enable Slack MCP Server」、購読 `member_joined_channel` を含む）になる。出力の `permissions_updated` が `true` なら、bot の scope が増えたので `install <app id> <0700 の dir>` を流し直し、`<dir>` の 2 つの file を `rm` する（同じ app なので bot のトークンは変わらない）。
   完了: `scripts/slack-manifest.sh <設定の項目> export <app id>` の `manifest` に、`oauth_config.scopes.user`、`settings.is_mcp_enabled: true`、`settings.event_subscriptions.bot_events` の `member_joined_channel` がある。
2. Client の値を保管庫に置く: `bh/slack-client.py`（`APP=<app id> OUT=<0700 の dir>`）が Basic Information から読んで `<dir>/client-id` と `<dir>/client-secret` に書く。`cat <dir>/client-id <dir>/client-secret | sh scripts/vault-set.sh <env>-slack-app-<workspace> client-id:text client-secret` で app の項目に足し、2 つの file を `rm` する。
   完了: `kurumi-op read op://Kurumi/<env>-slack-app-<workspace>/client-id` が `<数字>.<数字>` の形。
3. 繋ぐ: scope は app の利用者の scope（`scripts/slack-manifest.sh <設定の項目> export <app id> | jq -r '.manifest.oauth_config.scopes.user | join(" ")'`）。`kurumi oauth-client list` に `slack-mcp` がすでにあり、その Client の id が保管庫の `client-id` と違えば（ほかの Agent の app の Client が同じ名前を使っている）、繋がずに止めて利用者に聞く。
   1. `scripts/oauth-connect.sh start slack-mcp <env>-slack-app-<workspace> slack-mcp slack-mcp '<scope>' 53682 <dir>`
   2. `bh/slack-consent.py`（`URL_FILE=<dir>/url WORKSPACE=<名前>`）が許可を押す。
   3. `scripts/oauth-connect.sh wait <dir>`。
   完了: `kurumi connection list` に `slack-mcp` が Route `mcp` で出て、`kurumi oauth-client list` の `slack-mcp` の Client の id が保管庫の `client-id` と同じ。
4. Agent ごとの古い Slack MCP の Connection（`kurumi connection list` で宛先が `mcp.slack.com:443` の、`slack-mcp` 以外の行）があれば付け替える。その Connection を割り当てていた Agent（`kurumi assignment list`）ごとに `setup-kurumi-agent` の手順 2・3 を流し、`kurumi assignment remove <古い名前> --agent <Agent>` で外す。その後 `kurumi connection remove <古い名前>` と `kurumi oauth-client remove <古い Client>`（`slack-mcp` 以外）で消す。本番は、開発の Kurumi Home で通してから、操作ごとに利用者の確認を取って行う。
   完了: `kurumi connection list` で宛先が `mcp.slack.com:443` の行が `slack-mcp` だけ。

## 消す

取り消してから置き場所を消す（値が無いと、効かなくなったかを試せない）。

| 対象 | 取り消し | 確かめ |
| --- | --- | --- |
| Slack の app | `scripts/slack-manifest.sh <設定の項目> delete <app id>`。bot・app-level・MCP の利用者のトークンが全部効かなくなる。保管庫でその app の `client-id` が、`KURUMI_CLI` の Kurumi Home の OAuth Client にあれば断る（`slack-mcp` の app なら、先に `slack-mcp` の Connection と OAuth Client を消す） | `auth.test` が `account_inactive`、`apps.connections.open` が `invalid_auth` |
| GitHub の PAT | 値を `POST https://api.github.com/credentials/revoke`（認証なし、本文 `{"credentials":[...]}`）に送る。画面の削除はパスワードの再確認が要る | `GET /user` が 401 |
| Google の Client | `gcloud projects delete <project id>`（Client ごと消え、30 日は `undelete` で戻せる） | `gcloud projects describe` が `DELETE_REQUESTED` |
| Claude Code のトークン | 利用者が claude.ai の Settings → Claude Code で取り消す | — |

その後、`kurumi connection remove <name>`（先に `assignment remove`）と、`kurumi-op item delete <題名> --vault Kurumi`。
