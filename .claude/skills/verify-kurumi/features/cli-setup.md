# CLI での設定

利用者は CLI で Connection（接続）を登録し、DB を作り、Agent に Connection と Slack の app を割り当てる。値は保管（Kurumi Home の `connections.db`）に封をして置かれ、画面には出ない。設定が足りない Kurumi Home の Host は、決まった終了コードで起動を止める。

## Sub-features

- `connection-add` 標準入力から値を読んで登録し、`connection list` が出す。値の頭が違えば拒む。Slack の app（`--from slack-app`）は、2 つの値を提供元に確かめ、同じ app の 2 つ目の登録を断る。
- `migrate` 開発の `kurumi migrate`（本番は `kurumi update`）が DB を作り、既定の Agent `kurumi` と設定の置き場所ができる。
- `agent-set` Agent にモデル・git の名前・Slack の app の Connection（`--slack-app`）を割り当てる。`show` に出る。
- `startup-refusal` 設定が足りないと Host が終了コード 11 で止まり、`startup check failed` を出す。

## How to get to it (user POV)

- 端末で `kurumi connection add <name> --from anthropic|github --yes`、`kurumi assignment add <name> --cli --allow`、`kurumi connection add <name> --from slack-app --yes`、`kurumi agent set ...`、`kurumi set --slack-user <id>`、`kurumi show` を流す。開発では `bun run kurumi <command>`。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run。`up.sh` の出力に `added verify-model`、`migrated`、`updated agent kurumi`、`slack user: U1` がある。

- **一覧。** `kcli connection list`。`verify-model	anthropic	usable	cli	api.anthropic.com:443` の形の行が出て、値は出ない。Slack の `verify-slack	slack	usable	-	slack.com:443` の行も出る（Route には載らない）。
- **値の頭を拒む。** `echo bad-token | kcli connection add bad --from anthropic --yes; echo "exit $?"`。`value must start with sk-ant-oat` と終了コード 1。`kcli connection list` に `bad` が無い。
- **設定を見る。** `kcli show`。`agent kurumi`、`model: haiku`、`git: Kurumi <29683674+ashigirl96@users.noreply.github.com>`、`slack app: verify-slack`、`assignment: verify-model default: allow cli: api.anthropic.com:443 rules: 0`、`egress: restricted`、`slack user: U1`。続く `note:` の 3 行は Egress Policy の限界の説明である。
- **足りない設定で止まる。** Slack の app を割り当てた Agent の無い Kurumi Home で Host を起こす。`KURUMI_HOME="$RUN/bare" KURUMI_USER_HOME="$RUN/user" bun --no-env-file apps/host/src/cli.ts migrate`、`KURUMI_HOME="$RUN/bare" KURUMI_USER_HOME="$RUN/user" bun --no-env-file apps/host/src/main.ts; echo "exit $?"`。`startup check failed: config: no agent has a Slack app; assign one with kurumi agent set --slack-app` と終了コード 11。`rm -rf "$RUN/bare"` で戻す。
- **証明。** 各コマンドと標準出力・標準エラー・終了コードを `$RUN/evidence/cli-setup.txt` に書く。

## Gotchas

- `kcli` を使わずに `bun run kurumi` を流すと、worktree の `.kurumi` を開く。run の Kurumi Home ではない。
- Slack の app の登録と置き換えは `auth.test` と `apps.connections.open` を呼ぶので、`KURUMI_SLACK_API_BASE` に偽の Slack を指させないと本物の Slack に届いて拒まれる。`up.sh` の中では指させてある。手で足すときは `KURUMI_SLACK_API_BASE=$(cat "$RUN/slack.api")` を付ける。
- 1 つの Slack の app は 1 つの Agent にしか割り当てられない。
- `connection remove` は Agent に割り当てた Connection を拒み、使っている Agent ごとに外す命令を出す（Assignment は `kurumi assignment remove <connection> --agent <name>`、Slack の app は `kurumi agent set --agent <name> --no-slack-app`）。
- 2026-12-03 に 4 つとも通した。
