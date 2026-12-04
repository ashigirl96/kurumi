# 会話の停止とやり直し

管理の CLI が、会話の停止（`conversation stop`）、Agent の停止（`agent stop`）、会話の Session のやり直し（`conversation reset`）を行う。CLI は要求の行を `control_requests` に書き、動いている Host が 1 秒以内に読んで実行する。停止は Slack の作業中の表示（Working Indicator）の止めるボタンからもでき、Host が利用許可を確かめてから同じ要求の行を書く。やり直しは CLI だけで、Slack にスラッシュコマンドは無い。

## Sub-features

- `cmd-reset` `kcli conversation reset` で前の Session が `ended` になり、新しい Session が `active` になる。
- `cmd-reset-forgets` やり直しの後の発言は前の内容を覚えていない。
- `cmd-stop` `kcli conversation stop` で走っているターンが `interrupted|stopped` になり、会話には `作業を中断しました。` が投稿される。
- `cmd-agent-stop` `kcli agent stop` で、その Agent のすべての会話のターンが止まる。
- `cmd-indicator-stop` 作業中の表示の止めるボタンを利用者が押すと、`conversation stop` と同じに止まり、表示が消える。利用者でない人が押しても止まらない。

## How to get to it (user POV)

- Kurumi を動かすマシンで `kurumi conversation stop|reset --conversation <room> [--thread <ts>]` と `kurumi agent stop` を流す。`threads` 型の DM とチャンネルでは、答えたスレッドの根の ts を `--thread` に渡す。
- Slack で、ターンの間に発言に出る作業中の表示の止めるボタンを押す。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run で、`dm-turn` の「返事を受ける」を 1 度通し、`D1` に `pong` と答えたスレッドがある。DM の型は既定で `threads` なので、DM の本流への発言はそれぞれ、その発言の ts を根にしたスレッドの会話で答える。本流（`thread_root=''`）の会話には Session が無い。
- `DB="$RUN/home/kurumi.db"` を定義し、`SKILL.md` の `kcli` を使う。ターンが走っているスレッドの根は `TH=$(sqlite3 "$DB" "select c.thread_root from turns t join sessions s on s.id=t.session_id join conversations c on c.id=s.conversation_id where t.id>$T and t.maintenance is null order by t.id desc limit 1")` で読む。

- **新しい会話。** `P=$(sqlite3 "$DB" "select c.thread_root from conversations c join inbound_messages i on i.conversation_id=c.id where i.body like '%single word pong%' limit 1")`、`OLD=$(sqlite3 "$DB" "select s.id from sessions s join conversations c on c.id=s.conversation_id where c.thread_root='$P' and s.status='active'")` で控え、`kcli conversation reset --conversation D1 --thread $P`（出力は `requested to reset thread <P> of conversation D1`）。2 秒待つと `$OLD` の `status` が `ended` になり、そのスレッドの `active` が別の id で 1 行ある。`control_requests` の `reset` の行に `handled_at` が付く。
- **忘れている。** `N=...` で数を控え、`dm "What single word did you reply with earlier in this conversation? If there is no earlier reply, reply with exactly: unknown" --thread $P`、`wait unknown --since $N`。
- **止める。** `T=$(sqlite3 "$DB" "select coalesce(max(id),0) from turns")`、`bun $S "$RUN" dm "Run this exact Bash command and then reply with exactly: finished-counting. Command: for i in \$(seq 1 60); do echo \$i; sleep 1; done"`。`sqlite3 "$DB" "select 1 from tool_calls where turn_id>$T"` が行を返すまで待ち、上の式で `TH` を読んで `kcli conversation stop --conversation D1 --thread $TH`（出力は `requested to stop thread <TH> of conversation D1`）。`posts` に `作業を中断しました。` が届き、`select id,state,end_reason from turns where id>$T and maintenance is null` が `interrupted|stopped`、`outbound_messages` に `notice|delivered|作業を中断しました。`。70 秒待っても `finished-counting` は来ない。
- **Agent を止める。** 上の「止める」と同じ長いターンを新しい DM で始め、`kcli conversation stop` の代わりに `kcli agent stop` を流し、同じ結果になる。出力は `requested to stop every conversation of agent kurumi` で、`control_requests` の行は `conversation_id` が空である。
- **表示から止める。** 同じ長いターンを新しい DM で始め、`tool_calls` の行を待ち、`A=$(sqlite3 "$DB" "select indicator_anchor from turns where id>$T and maintenance is null order by id desc limit 1")`。`bun $S "$RUN" statuses | tail -1` が `"thread_ts":"$A","status":"processing"`。
  - `bun $S "$RUN" stop D1 "$A" --user U2`。2 秒後も `turns` は `running` のままで、`host.log` に `"detail":"stop not-allowed"` が出る。
  - `bun $S "$RUN" stop D1 "$A"`。`作業を中断しました。` が届き、`turns` が `interrupted|stopped`、`control_requests` に `stop` の行（`conversation_id` はそのスレッドの会話）、`statuses` の最後が `"status":"active"`。
  - 終わった後にもう一度 `bun $S "$RUN" stop D1 "$A"`。`host.log` に `"detail":"stop no-turn"` が出て、`control_requests` は増えない。Host は表示を消し直すので、`statuses` には `"status":"active"` がもう 1 行増える。
- **証明。** 上の各コマンドの出力と `control_requests` の行を `$RUN/evidence/session-commands.txt` に書く。

## Gotchas

- 要求は Host が 1 秒ごとに読むので、CLI を流した後に数秒待ってから DB を見る。
- `--thread` を付けずに `--conversation D1` だけで流すと、本流の会話を指す。`threads` 型の DM では、`conversation stop` はスレッドで走るターンを止めず（要求の行は書かれる）、`conversation reset` は `conversation D1 has no session to reset` で終了コード 1 になる。`kcli style set --conversation D1 --style timeline` の DM では、本流の会話が答えるので `--thread` は要らない。
- 停止はターンが無いときも要求の行だけ書くので、行だけでは止めた証明にならない。`turns` と `作業を中断しました。` の投稿を見る。
- 停止はツールが動き始めてから流す。`tool_calls` の行を待たないと、止める前にターンが終わることがある。`tool_calls` を待つループには 60 秒ほどの上限を付ける。
- `stop` の ts は、表示を付けた発言の ts（`turns.indicator_anchor`）である。`threads` 型の DM とスレッドでは根の ts になる。
- 新しい run では Memory の整理が `ended` の Session と保守のターン（`maintenance = 'memory'`）を足すので、`sessions` と `turns` は行の数ではなく id と `maintenance is null` で見る。
- 長いターンは新しい DM で始めるので、毎回別のスレッドと Session になる。同じ Session で長いコマンドを 2 回止められると、haiku は 3 回目を流さず「止めた理由を聞くまで流さない」と答えてターンを `completed` で終えるので、同じスレッドで長いターンを繰り返さない。
- 2026-12-04 に 5 つとも通した（止めてから投稿まで 1〜4 秒）。
