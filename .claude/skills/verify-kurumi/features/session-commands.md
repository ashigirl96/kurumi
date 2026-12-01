# 会話の停止とやり直し

管理の CLI が、会話の停止（`conversation stop`）、Agent の停止（`agent stop`）、会話の Session のやり直し（`conversation reset`）を行う。CLI は要求の行を `control_requests` に書き、動いている Host が 1 秒以内に読んで実行する。Slack にスラッシュコマンドは無い。

## Sub-features

- `cmd-reset` `kcli conversation reset` で前の Session が `ended` になり、新しい Session が `active` になる。
- `cmd-reset-forgets` やり直しの後の発言は前の内容を覚えていない。
- `cmd-stop` `kcli conversation stop` で走っているターンが `interrupted|stopped` になり、会話には `作業を中断しました。` が投稿される。
- `cmd-agent-stop` `kcli agent stop` で、その Agent のすべての会話のターンが止まる。

## How to get to it (user POV)

- Kurumi を動かすマシンで `kurumi conversation stop|reset <instance> --conversation <room> [--thread <ts>]` と `kurumi agent stop <instance>` を流す。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run で、`dm-turn` の「返事を受ける」を 1 度通し、`D1` に `pong` と答えた Session がある。
- `DB="$RUN/home/instances/dev/kurumi.db"` を定義し、`SKILL.md` の `kcli` を使う。

- **新しい会話。** `kcli conversation reset dev --conversation D1`、2 秒待って `sqlite3 "$DB" "select c.room,s.status from sessions s join conversations c on c.id=s.conversation_id"` が `D1|ended` と `D1|active` の 2 行。`control_requests` の行に `handled_at` が付く。
- **忘れている。** `N=...` で数を控え、`dm "What single word did you reply with earlier in this conversation? If there is no earlier reply, reply with exactly: unknown"`、`wait . --since $N` が `unknown`。
- **止める。** `T=$(sqlite3 "$DB" "select coalesce(max(id),0) from turns")`、`bun $S "$RUN" dm "Run this exact Bash command and then reply with exactly: finished-counting. Command: for i in \$(seq 1 60); do echo \$i; sleep 1; done"`。`sqlite3 "$DB" "select 1 from tool_calls where turn_id>$T"` が行を返すまで待ち、`kcli conversation stop dev --conversation D1`。`posts` に `作業を中断しました。` が届き、`turns` の新しい行が `interrupted|stopped`、`outbound_messages` に `notice|delivered|作業を中断しました。`。70 秒待っても `finished-counting` は来ない。
- **Agent を止める。** 上の「止める」の送信の後、`kcli conversation stop` の代わりに `kcli agent stop dev` を流し、同じ結果になる。
- **証明。** 上の各コマンドの出力と `control_requests` の行を `$RUN/evidence/session-commands.txt` に書く。

## Gotchas

- 要求は Host が 1 秒ごとに読むので、CLI を流した後に数秒待ってから DB を見る。
- 停止はターンが無いときも要求の行だけ書くので、行だけでは止めた証明にならない。`turns` と `作業を中断しました。` の投稿を見る。
- 停止はツールが動き始めてから流す。`tool_calls` の行を待たないと、止める前にターンが終わることがある。
- まだ流して確かめていない（スラッシュコマンドの手順から書き換えた）。
