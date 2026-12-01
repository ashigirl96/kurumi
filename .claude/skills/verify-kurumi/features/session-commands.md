# 会話のコマンド

Agent の名前のスラッシュコマンド `/<agent>` は、その会話のその Agent にだけ効く。`/<agent> stop` は走っているターンを止め、まだターンに渡していない発言を取り消す。`/<agent> reset` は Session を終えて新しい Session を始める。どちらも利用許可によらず利用者だけが使え、返事は利用者にだけ見える文で返る。

## Sub-features

- `cmd-reset` `/kurumi reset` で前の Session が `ended` になり、新しい Session が `active` になる。返事は `新しい会話を始めます。`。
- `cmd-reset-forgets` `reset` の後の発言は前の内容を覚えていない。
- `cmd-stop` `/kurumi stop` で走っているターンが `interrupted|stopped` になる。返事は `停止を受け付けました。` で、会話には `作業を中断しました。` が投稿される。
- `cmd-other-user` 利用者でない人のコマンドは効かず、返事も無い。

## How to get to it (user POV)

- Slack の DM かチャンネルで `/kurumi reset` か `/kurumi stop` を打つ。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run で、`dm-turn` の「返事を受ける」を 1 度通し、`D1` に `pong` と答えた Session がある。
- `DB="$RUN/home/instances/dev/kurumi.db"` を定義する。

- **ほかの人。** `bun $S "$RUN" slash reset --user U2`、1 秒待って `tail -1 "$RUN/evidence/slack.jsonl"` が `payload` の無い `ack`。`sqlite3 "$DB" "select c.room,s.status from sessions s join conversations c on c.id=s.conversation_id"` が `D1|active` の 1 行のまま。
- **新しい会話。** `bun $S "$RUN" slash reset`、1 秒待って `tail -1 "$RUN/evidence/slack.jsonl"`。`ack` の `payload` が `{"response_type":"ephemeral","text":"新しい会話を始めます。"}`。`sessions` が `D1|ended` と `D1|active` の 2 行。
- **忘れている。** `N=...` で数を控え、`dm "What single word did you reply with earlier in this conversation? If there is no earlier reply, reply with exactly: unknown"`、`wait . --since $N` が `unknown`。
- **止める。** `T=$(sqlite3 "$DB" "select coalesce(max(id),0) from turns")`、`bun $S "$RUN" dm "Run this exact Bash command and then reply with exactly: finished-counting. Command: for i in \$(seq 1 60); do echo \$i; sleep 1; done"`。`sqlite3 "$DB" "select 1 from tool_calls where turn_id>$T"` が行を返すまで待ち、`bun $S "$RUN" slash stop`。`grep '停止を受け付けました' "$RUN/evidence/slack.jsonl"` で `ack` を見る（この後に中断の投稿が続くので `tail -1` では取れない）、`posts` に `作業を中断しました。` が届き、`turns` の新しい行が `interrupted|stopped`、`outbound_messages` に `notice|delivered|作業を中断しました。`。70 秒待っても `finished-counting` は来ない。
- **証明。** 上の各コマンドの出力を `$RUN/evidence/session-commands.txt` に書く。`slack.jsonl` の `slash_commands` の `sent` と `ack` の組が残る。

## Gotchas

- コマンドの返事は `chat.postEphemeral` ではなく、Socket Mode の ack の `payload` に入る。`ephemerals` には出ない。`slack.jsonl` の `ack` を見る。
- `slash` は `/kurumi` を送る。Agent を足したときは `/<agent>` が要るが、`slack.ts` はまだ Agent の名前を選べない。
- `stop` はターンが無いときも `停止を受け付けました。` を返すので、返事だけでは止めた証明にならない。`turns` と `作業を中断しました。` の投稿を見る。
- `stop` はツールが動き始めてから送る。`tool_calls` の行を待たないと、止める前にターンが終わることがある。
- 2026-12-01 に 4 つとも通した。
