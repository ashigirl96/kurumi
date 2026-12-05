# CLI での設定

利用者は CLI で Connection（接続）を登録し、DB を作り、Agent に Connection と Slack の app を割り当てる。値は保管（Kurumi Home の `connections.db`）に封をして置かれ、画面には出ない。設定が足りない Kurumi Home の Host は、決まった終了コードで起動を止める。

## Sub-features

- `connection-add` 標準入力から値を読んで登録し、`connection list` が出す。値の頭が違えば拒む。Slack の app（`--from slack-app`）は、2 つの値を提供元に確かめ、同じ app の 2 つ目の登録を断る。
- `migrate` 開発の `kurumi migrate`（本番は `kurumi update`）が DB を作り、既定の Agent `kurumi` と設定の置き場所ができる。
- `agent-set` Agent にモデル・git の名前・Slack の app の Connection（`--slack-app`）を割り当てる。`show` に出る。`--no-slack-app` で外す。
- `agent-create` Slack の App Configuration Token を入れた後の `agent create <名前>` が、Agent と Slack の app を作り、Host を止めずにその app の接続を足す。新しい Agent は既定の Agent のモデル・git の名前・モデルの Assignment を写す。
- `slack-user` `set --slack-user` で利用者を変えると、動いている Host にも次の受信から効く。
- `schedule-settings` `agent set --schedule-limit --schedule-days`（利用者以外が登録した予定の 1 人あたりの件数と期限）と `set --occurrence-slots`（予定の回のターンの枠、1〜2）を変え、`show` に出る。範囲の外の値と、選択肢の無い `set` を断る。
- `startup-refusal` 設定が足りないと Host が終了コード 11 で止まり、`startup check failed` を出す。

## How to get to it (user POV)

- 端末で `kurumi connection add <name> --from anthropic|github --yes`、`kurumi assignment add <name> --cli --allow`、`kurumi connection add <name> --from slack-app --yes`、`kurumi agent set ...`、`kurumi slack config set`、`kurumi agent create <名前>`、`kurumi set --slack-user <id>`、`kurumi set --occurrence-slots <n>`、`kurumi agent set --schedule-limit <n> --schedule-days <n>`、`kurumi show` を流す。開発では `bun run kurumi <command>`。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run。`up.sh` の出力に `added verify-model`、`migrated`、`updated agent kurumi`、`slack user: U1` がある。

- **一覧。** `kcli connection list`。`verify-model	anthropic	usable	cli	api.anthropic.com:443` の形の行が出て、値は出ない。Slack の `verify-slack	slack	usable	-	slack.com:443` の行も出る（Route には載らない）。
- **値の頭を拒む。** `echo bad-token | kcli connection add bad --from anthropic --yes; echo "exit $?"`。`value must start with sk-ant-oat` と終了コード 1。`kcli connection list` に `bad` が無い。
- **同じ Slack の app を拒む。** `printf 'xapp-verify\nxoxb-verify\n' | KURUMI_SLACK_API_BASE=$(cat "$RUN/slack.api") kcli connection add dup --from slack-app --yes; echo "exit $?"`。`that Slack app is already registered as verify-slack` と終了コード 1。`connection list` に `dup` が無い。
- **設定を見る。** `kcli show`。最初の行が `host: running`、続いて `agent kurumi`、`model: haiku`、`git: Kurumi <29683674+ashigirl96@users.noreply.github.com>`、`schedules by others: 3 each, 30 days`、`slack app: verify-slack`、`assignment: verify-model default: allow cli: api.anthropic.com:443 rules: 0`、`egress: restricted`、`slack user: U1`、`occurrence slots: 2`。続く `note:` の 3 行は Egress Policy の限界の説明である。`up.sh --github real` の run では `assignment: verify-github ...` の行も並ぶ。
- **Slack の app を外す。** `kcli agent set --slack-app verify-slack --no-slack-app` は `pass --slack-app or --no-slack-app, not both` と終了コード 1。`kcli connection remove verify-slack` は `connection verify-slack is still used; free it first:` と、外す命令 `kurumi agent set --agent kurumi --no-slack-app` を出して終了コード 1。`kcli agent set --no-slack-app` は `updated agent kurumi` で、`show` から `slack app:` の行が消える。`kcli agent set --slack-app verify-slack` で戻す。外した後に `connection remove verify-slack` を流さない（Gotchas）。
- **2 つ目の Agent。** `--app` で別の Agent に送る手順は、この Agent を前提にする。`printf 'xoxe.xoxp-1-config\nxoxe-1-config\n' | KURUMI_SLACK_API_BASE=$(cat "$RUN/slack.api") kcli slack config set` は `stored the Slack App Configuration Token of workspace T1`（1 行目は偽の Slack の設定トークン、2 行目はその refresh token）。`KURUMI_SLACK_API_BASE=$(cat "$RUN/slack.api") kcli agent create work` は `created the Slack app A1 (work)` と `linked agent work to slack-work` を出して終了コード 0。数秒のうちに `bun $S "$RUN" status` の `open` が 2 になり、`bun $S "$RUN" apps` が `{"id":"A1","name":"work","deleted":false,"tokens":1}`、`kcli show` に `agent work` と `slack app: slack-work` が出る。`bun $S "$RUN" dm "Reply with exactly the single word plum and nothing else." --app A1` には `"app":"A1"` の付いた `plum` が返り、`inbound_messages` の会話の `agent` が `work` になる。既定の Agent には `--app xapp-verify` で送る。`KURUMI_SLACK_API_BASE=$(cat "$RUN/slack.api") kcli agent remove work --yes` で戻す（`deleted the Slack app A1` を出し、`open` が 1 に、`apps` の `deleted` が `true` になる。`$RUN/home/agents/work` の作業場所と Memory は残る）。
- **予定の設定。** `kcli agent set --schedule-limit 5 --schedule-days 7` は `updated agent kurumi` で、`show` が `schedules by others: 5 each, 7 days`。`kcli agent set --schedule-limit 0` は `--schedule-limit is a whole number of 1 or more` と終了コード 1。`kcli set --occurrence-slots 1` は `occurrence slots: 1` で、`show` も同じ。`kcli set --occurrence-slots 3` は `--occurrence-slots is a whole number from 1 to 2` と終了コード 1（ターンの枠 3 つのうち 1 つを生の発言に残す）。`kcli set` だけは `give --slack-user or --occurrence-slots` と終了コード 1。`kcli agent set --schedule-limit 3 --schedule-days 30` と `kcli set --occurrence-slots 2` で戻す。
- **利用者を変える。** `kcli set --slack-user U2`（出力は `slack user: U2`）の後、Host を起こし直さずに `bun $S "$RUN" dm "Reply with exactly the single word lemon and nothing else." --user U2` に `lemon` が返り、`U1` の DM には返事が無い。`kcli set --slack-user U1` で戻す。
- **足りない設定で止まる。** Slack の app を割り当てた Agent の無い Kurumi Home で Host を起こす。`KURUMI_HOME="$RUN/bare" KURUMI_USER_HOME="$RUN/user" bun --no-env-file apps/host/src/cli.ts migrate`、`KURUMI_HOME="$RUN/bare" KURUMI_USER_HOME="$RUN/user" bun --no-env-file apps/host/src/main.ts; echo "exit $?"`。`startup check failed: config: no agent has a Slack app; assign one with kurumi agent set --slack-app` と終了コード 11。`rm -rf "$RUN/bare"` で戻す。
- **証明。** 各コマンドと標準出力・標準エラー・終了コードを `$RUN/evidence/cli-setup.txt` に書く。

## Gotchas

- `kcli` を使わずに `bun run kurumi` を流すと、worktree の `.kurumi` を開く。run の Kurumi Home ではない。
- Slack の app の登録と置き換えは `auth.test` と `apps.connections.open` を呼ぶので、`KURUMI_SLACK_API_BASE` に偽の Slack を指させないと本物の Slack に届いて拒まれる。`up.sh` の中では指させてある。手で足すときは `KURUMI_SLACK_API_BASE=$(cat "$RUN/slack.api")` を付ける。
- `agent create` の後は、`slack.ts` の送る操作の `--app` を省くと、最後に開いた接続、つまり新しい Agent の app に届く。`cli-setup` は続けて流す順の最初なので、`agent remove` で戻さないと、`--app` を付けない後の手順がすべて新しい Agent に届く。
- 1 つの Slack の app は 1 つの Agent にしか割り当てられない。
- `connection remove` は Agent に割り当てた Connection を拒み、使っている Agent ごとに外す命令を出す（Assignment は `kurumi assignment remove <connection> --agent <name>`、Slack の app は `kurumi agent set --agent <name> --no-slack-app`）。
- 動いている Host の Slack の app の Connection を消すと、付け直しても、その Host の返事の配達は `cannot read the Slack app of agent kurumi: ConnectionUnavailable`（`host.log`）で落ち続ける。doctor はすべて `ok` のままなので気づきにくい。Host は app を起動のときに読むので（`apps/host/README.md` の「Slack の app を Connection にする」）、消してしまった run は `down.sh` で捨てて起こし直す。
- 2026-12-04 に `agent-create` の外の 6 つを、2026-12-05 に `agent-create` を通した。
