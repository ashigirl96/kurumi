---
name: verify-kurumi
description: Kurumi の Host Application を、利用者と同じ道筋で動かして振る舞いを確かめる。隔てた Kurumi Home・偽の Slack・本物の Docker と Claude Code で開発の Host を 1 つ起こし、Slack の DM・チャンネルの発言と作業中の表示の停止を送り、返事・ゲートウェイのログ・DB の行を証拠に残す。Host・Slack Channel・Agent Runtime・Credential Gateway・CLI の変更が実際に動くかを示すとき、PR の Evidence を取るときに使う。
---

# verify-kurumi

Kurumi は Slack の発言をエージェントに渡す常駐の Host である。利用者が触る面は 2 つある。

- **Slack**（主）: DM、チャンネルでのメンション、ターンの間に出る作業中の表示（Working Indicator）の停止。やり直しと、Slack を通さない停止は管理の CLI（`kcli conversation stop|reset`、`kcli agent stop`）で行う。ここでは偽の Slack（`packages/slack-channel/src/testing.ts` の `fakeSlack`）を `KURUMI_SLACK_API_BASE` で Host に繋ぐ。Host から見た Slack の API の境目はここで切れているので、境目より内側（Socket Mode の受信、利用許可、ターン、送信、ゲートウェイ、コンテナ）はすべて本物が動く。
- **CLI**（`bun apps/host/src/cli.ts`、本番では `kurumi`）: Connection・Assignment・Rule・Egress Policy・Slack の利用者・Agent・利用許可・Memory の控えの設定。

機能ごとの手順は [`features/README.md`](features/README.md) にある。確かめる機能の file を読んでから動かす。

## 起動（Launch）

前提: Docker Desktop が動いている。repo の root で `bun install` 済み（main を取り込んだら流し直す。workspace の package が増えた後だと、`up.sh` が `Cannot find module '@kurumi/...'` で落ちる）。資格情報は `packages/agent-runtime/src/real/` の本物の確認と同じ環境変数で渡す。

```sh
CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> \
  sh .claude/skills/verify-kurumi/scripts/up.sh                 # GitHub の Connection は作らない
CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> GITHUB_REAL_PAT=<検証用リポジトリに書ける PAT> \
  sh .claude/skills/verify-kurumi/scripts/up.sh --github real   # kurumi-sandbox に届く本物の PAT
```

- `up.sh` は、モデルと GitHub の値を `connection add --from anthropic|github --yes` に渡して Connection にし（GitHub は提供元に確かめられる）、Slack の値を `connection add --from slack-app --yes` で Connection にする。Host を起こす前に環境から消す。

### 本物の Slack に繋ぐ

偽の Slack では分からないもの（本物の Socket Mode、manifest の権限、Slack の表示）を確かめるときは、`--slack real` で本物の Slack の app に繋ぐ。

```sh
CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> \
SLACK_REAL_APP_TOKEN=<xapp-> SLACK_REAL_BOT_TOKEN=<xoxb-> SLACK_REAL_USER=<利用者の Slack の user id> \
  sh .claude/skills/verify-kurumi/scripts/up.sh --slack real
```

- app は、ほかの Host が使っていないものにする。同じ app に 2 つの Host が繋ぐと、Socket Mode はイベントごとに片方にだけ届けるので、本番の Host と受信を取り合う。
- `--slack real` の run どうしは、Slack の app のロック（`$TMPDIR/kurumi-verify/slack-locks`）を共にする。同じ app の run が動いている間は、2 つ目の Host が `Slack app ... is already used by another running host` で止まり、`up.sh` が失敗する。先の run を `down.sh` で止めてから起こす。
- `scripts/slack.ts` は偽の Slack だけを動かす。本物の Slack では、利用者の Slack から送り、bot をチャンネルに招き、`kcli access set` と `kcli style set` で許可と会話の型を決める。
- 証拠は、Slack の画面に加えて `host.log`、DB、`$RUN/home/agents/kurumi/sessions/<session>/cfg/projects/` の会話記録（エージェントが受け取った入力）から取る。`slack.jsonl` は作られない。
- `doctor.sh` は、偽の Slack の process と接続の数を飛ばす。

- 最後の行が `RUN=<run-dir>` である。以降はこの値を `RUN` に入れて使う。最初に出る `RUN=... (creating)` の行は、途中で落ちたときに場所を知るためのもので、`grep RUN=` では両方が当たるので `tail -1` で取る。run-dir は `$TMPDIR/kurumi-verify/kv-<6 桁の 16 進>/`。
- 準備ができた印は、出力の `ready: host pid ...` と、`$RUN/evidence/host.log` の `"event":"connected"`。初回はイメージの build で数分かかる。2 回目からは 20 秒ほど。
- `up.sh` がすること: イメージの用意（`image prepare`）、偽の Slack と操作用の server の起動、空の Kurumi Home（`$RUN/home`、所有者はこの worktree）に Connection を登録（model の `verify-model` は本物、Slack の app の `verify-slack` は偽の値、`--github real` なら本物の `verify-github`）、`migrate` で DB と既定の Agent の作成、既定の Agent `kurumi` に `--model haiku`・git の名前・`--slack-app verify-slack` を設定、model と GitHub の Connection を `assignment add --cli --allow` で割り当て、Slack の利用者を `U1` にする、Host を前面の入口 `apps/host/src/main.ts` で裏に起動。
- 隔て方: `KURUMI_HOME=$RUN/home` と `KURUMI_USER_HOME=$RUN/user` を Host と CLI の両方に渡す。Slack の app のロック（`locks/`）も `$RUN/user` の下に移るので、本番の `~/.kurumi`、`~/.local/share/kurumi`、LaunchAgent には触らない。Docker の資源は名前と名札に Kurumi Home の id が入るので、本番と別の run を巻き込まない。run はいくつ並べてもよい。
- 本番の Host（`launchctl list | grep dev.kurumi.host`）は動かさない、止めない、操作しない。

CLI を手で流すときは、同じ隔て方で流す。

```sh
kcli() { KURUMI_HOME="$RUN/home" KURUMI_USER_HOME="$RUN/user" bun --no-env-file apps/host/src/cli.ts "$@"; }
kcli show
```

## 診断（Doctor）

何かおかしいと思ったら、まずこれを流す。読むだけで、何も変えない。

```sh
sh .claude/skills/verify-kurumi/scripts/doctor.sh "$RUN"
```

1 行ずつ `ok` か `FAIL` を出し、どれかが落ちれば 1 で終わる。見るもの: 偽の Slack と Host の process、`connected` のログ、`startup check failed` が無いこと、Socket Mode の接続が 1 つ、`show` が `host: running`、この run の中継のコンテナ、`host.lock` が `worktree`（このコードの Host）であること。

Host が起動で止まったら、`$RUN/evidence/host.log` の `startup check failed: <確認の名前>: <理由>` と終了コードを、`apps/host/README.md` の「起動の順序」「終了コード」と突き合わせる。

## 操作（Drive）

Slack の操作はすべて `scripts/slack.ts` で行う。偽の Slack の利用者は `U1`（利用者、`verify-user`）と `U2`（ほかの人、`verify-other`）、DM は `D1`、チャンネルは `C1`（`verify-channel`）、bot の user id は `UBOT1`。

```sh
S=.claude/skills/verify-kurumi/scripts/slack.ts
bun $S "$RUN" dm "Reply with exactly the single word pong and nothing else."
bun $S "$RUN" wait pong --timeout 240          # 一致した投稿の JSON とタブと秒数を出す。時間切れは 1 で終わり、それまでの投稿を出す
bun $S "$RUN" mention C1 "<文>" [--user U2]    # 本文の頭に <@UBOT1> を付けて送る
bun $S "$RUN" apps                             # kurumi slack create-app・agent create が API で作った app（id・name・deleted・icon・token の数）
bun $S "$RUN" dm "<文>" --app A1               # dm・mention・say・stop・press・submit は --app で、その app の Socket Mode の接続へ送る（既定は最後の接続）。既定の Agent の app は、トークンで --app xapp-verify と指す
bun $S "$RUN" say C1 "<文>"                    # メンションなしのチャンネルの発言
bun $S "$RUN" posts [--since N]                # chat.postMessage を 1 行 1 JSON で（blocks があれば付く）
bun $S "$RUN" ephemerals                       # chat.postEphemeral（利用者にだけ見える文）
bun $S "$RUN" statuses                         # agents.sessions.setStatus（作業中の表示。processing で出て active で消える）
bun $S "$RUN" stop D1 <表示を付けた ts> [--user U2]  # 作業中の表示の止めるボタンを押す。ts は turns.indicator_anchor
bun $S "$RUN" buttons [--since N]              # 投稿のボタン（channel・ts・action_id・value・label）を 1 行 1 JSON で
bun $S "$RUN" press D1 <ts> <action_id> <value> [--user U2]  # ボタンを押す（block_actions）
bun $S "$RUN" views                            # views.open で開いたモーダル
bun $S "$RUN" submit <選んだ value> [--view N] [--user U2]  # モーダル N（既定は最後）を、その選択肢で確定する（view_submission）
bun $S "$RUN" updates                          # chat.update（書き換えた投稿。blocks があれば付く）
bun $S "$RUN" status                           # 接続の数と、投稿・ack の数
bun $S "$RUN" hold chat.postMessage --nth 2    # 今から 2 回目の呼び出しを、release まで止める。--after なら偽の Slack が先に処理する（投稿は出たが Host に返事が届かない）
bun $S "$RUN" release                          # 止めた呼び出しに 503 を返し、止めるのをやめる
```

- 前の返事と取り違えないよう、送る前に `posts | wc -l` で数を控え、`wait --since <数>` で待つ。
- 送った時点で接続が無ければ `no open Socket Mode connection` で落ちる。そのときは doctor を流す。
- 返事を確かめやすいよう、モデルには決まった 1 語を答えさせる。haiku で 1 ターンは 2〜10 秒ほど。
- 複数の部分に分かれる長い答えを確かめるときは、`up.sh --model sonnet` で起こす。haiku は長い答えを縮めて返し、分割が起きない。
- 配達の途中で Host が落ちる場面は、`hold` で後の部分を止め、`kill -9 "$(cat "$RUN/host.pid")"` で Host を落とし、`release` してから `sh .claude/skills/verify-kurumi/scripts/start-host.sh "$RUN"` で起こし直す。`start-host.sh` は偽の Slack の宛先を Host に渡し、`host.pid` を書き換えるので、`down.sh` が起こし直した Host も止める。止めた呼び出しと捨てた呼び出しは `slack.jsonl` に `hold`・`dropped` として残る。
- `--app` で送る 2 つ目の Agent は、[`features/cli-setup.md`](features/cli-setup.md) の「2 つ目の Agent」の手順で足す。足した後は `--app` を省くと新しい Agent に届き、既定の Agent には `--app xapp-verify` で送る。
- `--app` に当たる接続が無いと、送る操作は `no open Socket Mode connection for app ...` で落ちる。

状態は Kurumi Home の DB（`$RUN/home/kurumi.db`）で見る。Host が動いている間も読める。

```sh
sqlite3 -header "$RUN/home/kurumi.db" \
  "select i.id,c.room,i.sender,i.from_user,i.body,i.outcome,i.turn_id from inbound_messages i join conversations c on c.id=i.conversation_id;
   select id,state,end_reason from turns;
   select c.room,c.agent,s.status from sessions s join conversations c on c.id=s.conversation_id;
   select kind,state,body from outbound_messages;"
```

## 証拠（Evidence）

置き場所は `$RUN/evidence/` で、片付けの後も残る。自分で取ったもの（コマンドの出力、DB の問い合わせの結果）もここに書く。

| file | 中身 | 書き手 |
| --- | --- | --- |
| `host.log` | Host の JSON の行。`connected`、ゲートウェイの `deny`（407・400）と `revoke`、起動の失敗。判断した要求の記録は、ここではなく DB の `gateway_requests` にある | Host |
| `slack.jsonl` | 送ったもの（`sent`）、押したボタン（`press`）と確定（`submit`）、Host の ack（`ack`）、投稿（`post`）、`ephemeral`、作業中の表示（`status`）、モーダル（`view`）、書き換え（`update`）を時刻つきで | `slack.ts serve` |
| `kurumi.db` | 片付けの時点の DB の写し | `down.sh` |
| `image.txt` | 使ったイメージのタグと ID | `up.sh` |

証明の決まり:

- 利用者の道筋を通す。偽の Slack に発言を送り、Host が Slack の API に投稿したものを見る。`Runtime` を直接呼ぶ、DB に行を書く、といった近道は証明にならない。
- 操作と結果の両方を残す。`slack.jsonl` の `sent` と `post` の組がそれにあたる。
- 見えるものと一緒に副作用を確かめる。返事の文だけでなく、`inbound_messages` の `turn_id`・`outcome`、`turns` の `state`、`outbound_messages` の `delivered`、`gateway_requests` の `api.anthropic.com` への `status = 200` の行を見る（`sqlite3 "$RUN/home/kurumi.db" "select host,method,path,decision,rule,outcome,refusal,status from gateway_requests"`）。
- 偽物は Slack だけである。モデル（本物の Claude Code のトークン）、Docker、ゲートウェイ、中継、Connection の保管は本物が動く。GitHub は `--github real` のときだけ本物で、既定では GitHub の Connection が無いので、GitHub への通信はゲートウェイが Egress Policy で断る（403、`gateway_requests` の `refusal = 'egress'`）。
- 証拠に資格情報の値を書かない。`CLAUDE_REAL_TOKEN` と `GITHUB_REAL_PAT` の値は環境変数で `up.sh` に渡すだけにし、表示も記録もしない。`slack.jsonl` の `token` は偽の値（`xoxb-verify`）である。

## 片付け（Cleanup）

```sh
sh .claude/skills/verify-kurumi/scripts/down.sh "$RUN"
```

- この run の Host に SIGTERM を送り（30 秒で SIGKILL）、DB を `evidence/kurumi.db` に写し、偽の Slack を止め、この Kurumi Home の id の中継・コンテナ・ネットワークの残りを消し、`$RUN/home` と `$RUN/user` を消す。
- `evidence/` は消さない。最後に残した file の一覧を出す。
- 何度流しても同じ状態になる。失敗した試みの後も必ず流す。
- process は pid file のものだけを止める。名前で探して止めない。`kurumi-verify/kv-` の下でない dir は拒む。
- run-dir ごと消すのは、証拠が要らなくなってから利用者が行う。

途中で落ちて pid file が無いときは、`$RUN/evidence/host.log` の時刻と `ps -o pid,command -ax | grep "$RUN"` で、この run の process だけを探す。

## Helpers

| script | 使い方 |
| --- | --- |
| `scripts/up.sh` | `sh up.sh [--github real] [--slack real] [--model <name>]`。最後の行が `RUN=<run-dir>` |
| `scripts/doctor.sh` | `sh doctor.sh "$RUN"` |
| `scripts/slack.ts` | `bun slack.ts "$RUN" <command>`。引数なしで使い方を出す |
| `scripts/start-host.sh` | `sh start-host.sh "$RUN"`。その run の Host を裏に起こし、Slack に繋がるまで待つ。`up.sh` も使う |
| `scripts/down.sh` | `sh down.sh "$RUN"` |

## この方法で確かめられないもの

- 偽の Slack では、本物の Slack（Socket Mode の接続の振り分け、manifest、`users.info` の本物の応答、Slack の表示）は分からない。偽の Slack は `auth.test` に `T1`/`B1`/`UBOT1` を返す。これは「本物の Slack に繋ぐ」で確かめる。
- LaunchAgent・Release・`kurumi update`。これは `apps/host/src/real/release-check.ts`（`apps/host/src/real/README.md`）が受け持つ。
- コンテナの隔離と SDK の版に依る振る舞い。これは `packages/agent-runtime/src/real/`（`KURUMI_REAL_CHECKS=1`）が受け持つ。
- OAuth の Connection とリモートの MCP。前提と理由は [`features/README.md`](features/README.md) の「地図にまだ無いもの」にある。
