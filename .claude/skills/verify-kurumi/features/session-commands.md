# 会話の停止とやり直し

管理の CLI が、会話の停止（`conversation stop`）、Agent の停止（`agent stop`）、会話の Session のやり直し（`conversation reset`）を行う。CLI は要求の行を `control_requests` に書き、動いている Host が 1 秒以内に読んで実行する。停止は Slack の作業中の表示（Working Indicator）の止めるボタンからもでき、Host が利用許可を確かめてから同じ要求の行を書く。やり直しは CLI だけで、Slack にスラッシュコマンドは無い。

## Sub-features

- `cmd-reset` `kcli conversation reset` で前の Session が `ended` になり、新しい Session が `active` になる。
- `cmd-reset-forgets` やり直しの後の発言は前の内容を覚えていない。
- `cmd-stop` `kcli conversation stop` で走っているターンが `interrupted|stopped` になり、会話には `作業を中断しました。` が投稿される。
- `cmd-agent-stop` `kcli agent stop` で、その Agent のすべての会話のターンが止まる。
- `cmd-indicator-stop` 作業中の表示の止めるボタンを利用者が押すと、`conversation stop` と同じに止まり、表示が消える。利用者でない人が押しても止まらない。

## How to get to it (user POV)

- Kurumi を動かすマシンで `kurumi conversation stop|reset --conversation <room> [--thread <ts>]` と `kurumi agent stop` を流す。
- Slack で、ターンの間に発言に出る作業中の表示の止めるボタンを押す。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run で、`dm-turn` の「返事を受ける」を 1 度通し、`D1` に `pong` と答えた Session がある。
- `DB="$RUN/home/kurumi.db"` を定義し、`SKILL.md` の `kcli` を使う。

- **新しい会話。** `OLD=$(sqlite3 "$DB" "select s.id from sessions s join conversations c on c.id=s.conversation_id where c.room='D1' and c.thread_root='' and s.status='active'")` で控え、`kcli conversation reset --conversation D1`（出力は `requested to reset conversation D1`）。2 秒待つと `$OLD` の `status` が `ended` になり、`D1` の `active` が別の id で 1 行ある。`control_requests` の `reset` の行に `handled_at` が付く。
- **忘れている。** `N=...` で数を控え、`dm "What single word did you reply with earlier in this conversation? If there is no earlier reply, reply with exactly: unknown"`、`wait . --since $N` が `unknown`。
- **止める。** 長いターンを始める前に、毎回 `kcli conversation reset --conversation D1` で会話をやり直して 2 秒待つ（「Agent を止める」「表示から止める」も同じ）。`T=$(sqlite3 "$DB" "select coalesce(max(id),0) from turns")`、`bun $S "$RUN" dm "Run this exact Bash command and then reply with exactly: finished-counting. Command: for i in \$(seq 1 60); do echo \$i; sleep 1; done"`。`sqlite3 "$DB" "select 1 from tool_calls where turn_id>$T"` が行を返すまで待ち、`kcli conversation stop --conversation D1`。`posts` に `作業を中断しました。` が届き、`select id,state,end_reason from turns where id>$T and maintenance is null` が `interrupted|stopped`、`outbound_messages` に `notice|delivered|作業を中断しました。`。70 秒待っても `finished-counting` は来ない。
- **Agent を止める。** 上の「止める」の送信の後、`kcli conversation stop` の代わりに `kcli agent stop` を流し、同じ結果になる。`control_requests` の行は `conversation_id` が空である。
- **表示から止める。** 上の「止める」と同じ長いターンを始め、`tool_calls` の行を待ち、`A=$(sqlite3 "$DB" "select indicator_anchor from turns where id>$T and maintenance is null order by id desc limit 1")`。`bun $S "$RUN" statuses | tail -1` が `"thread_ts":"$A","status":"processing"`。
  - `bun $S "$RUN" stop D1 "$A" --user U2`。2 秒後も `turns` は `running` のままで、`host.log` に `"detail":"stop not-allowed"` が出る。
  - `bun $S "$RUN" stop D1 "$A"`。`作業を中断しました。` が届き、`turns` が `interrupted|stopped`、`control_requests` に `stop` の行（`conversation_id` は D1 の会話）、`statuses` の最後が `"status":"active"`。
  - 終わった後にもう一度 `bun $S "$RUN" stop D1 "$A"`。`host.log` に `"detail":"stop no-turn"` が出て、`control_requests` は増えない。Host は表示を消し直すので、`statuses` には `"status":"active"` がもう 1 行増える。
- **証明。** 上の各コマンドの出力と `control_requests` の行を `$RUN/evidence/session-commands.txt` に書く。

## Gotchas

- 要求は Host が 1 秒ごとに読むので、CLI を流した後に数秒待ってから DB を見る。
- 停止はターンが無いときも要求の行だけ書くので、行だけでは止めた証明にならない。`turns` と `作業を中断しました。` の投稿を見る。
- 停止はツールが動き始めてから流す。`tool_calls` の行を待たないと、止める前にターンが終わることがある。
- `stop` の ts は、表示を付けた発言の ts（`turns.indicator_anchor`）である。DM では利用者の発言の ts、threads 型のスレッドでは根の ts になる。
- 新しい run では Memory の整理が `ended` の Session と保守のターン（`maintenance = 'memory'`）を足すので、`sessions` と `turns` は行の数ではなく id と `maintenance is null` で見る。
- 同じ Session で長いコマンドを 2 回止められると、haiku は 3 回目を流さず「止めた理由を聞くまで流さない」と答えてターンを `completed` で終える。`tool_calls` の行は来ず、待ちは終わらない。止める手順の前に会話をやり直すのはこのためで、`tool_calls` を待つループには 60 秒ほどの上限を付ける。
- 2026-12-04 に 5 つとも通した（止めてから投稿まで 1〜3 秒）。
