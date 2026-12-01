# チャンネルと利用許可

`threads` 型（チャンネルの既定）の本流では、Agent の bot へのメンションを含む発言でだけ動き、本流のメンションにはその発言の下のスレッドで、新しい Session が答える（スレッドは親の会話の利用許可に従う）。動いてよいか、誰の発言で動くかは、Agent と会話の組ごとの Access（利用許可）で決まる。値は `none`（未許可）、`user`（利用者のみ）、`everyone`（bot 以外の全員）。未許可の会話で利用者がメンションすると、設定の仕方を利用者にだけ見える文で返す。変更は Host を再起動せずに次の発言から効き、許可を下げると走っているターンが止まる。

## Sub-features

- `access-guidance` 未許可の会話で利用者がメンションすると、`access set` の案内が ephemeral で届く。
- `access-user` `user` にすると、利用者のメンションに返事をする。
- `access-user-other` `user` の会話では、ほかの人のメンションに返事をせず、本流の発言として会話履歴に残すだけにする。
- `access-everyone` `everyone` にすると、ほかの人のメンションでもターンが動く。
- `access-no-mention` 本流のメンションの無い発言は、エージェントを起こさずに会話履歴に残す。
- `access-downgrade` 許可を下げると、走っているターンが 1 秒ほどで止まり、会話に「作業を中断しました。」が届く。

## How to get to it (user POV)

- Slack のチャンネルで `@<bot>` を付けて発言する。
- Kurumi を動かすマシンで `kurumi access set <instance> [--agent <agent>] --conversation <id> --access none|user|everyone` と `kurumi access list <instance>` を流す。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run。`kcli access list dev` が何も出さない。
- `np() { bun $S "$RUN" posts | wc -l | tr -d ' '; }` と `DB="$RUN/home/instances/dev/kurumi.db"` を定義する。

- **未許可の案内。** `bun $S "$RUN" mention C1 "say pong"`、2 秒待って `bun $S "$RUN" ephemerals`。`"channel":"C1","user":"U1"` で `この会話では、まだ kurumi を使えません。` から始まり、`kurumi access set dev --agent kurumi --conversation C1 --access user` を含む文が出る。`posts` は増えない。
- **利用者のみにする。** `kcli access set dev --conversation C1 --access user`。出力は `access of agent kurumi in C1: user`。`kcli access list dev` が `kurumi	C1	user`。
- **利用者のメンション。** `N=$(np)`、`bun $S "$RUN" mention C1 "Reply with exactly the single word ping and nothing else."`、`bun $S "$RUN" wait ping --since $N`。`{"channel":"C1","text":"ping"}`。
- **ほかの人のメンション。** `N=$(np)`、`bun $S "$RUN" mention C1 "Reply with exactly the word zebra" --user U2`、10 秒待って `posts --since $N` が空。`sqlite3 "$DB" "select wakes, turn_id is null from inbound_messages where sender = 'U2'"` が `0|1`（起こさずに残した行）。
- **メンションなし。** `bun $S "$RUN" say C1 "Reply with exactly the word kiwi"`、3 秒待って `sqlite3 "$DB" "select count(*), sum(wakes) from inbound_messages where body like '%kiwi%'"` が `1|0`。`posts` は増えない。
- **全員にする。** `kcli access set dev --conversation C1 --access everyone`、`N=$(np)`、同じ U2 のメンションを送り、`bun $S "$RUN" wait . --since $N`。投稿が来て、`sqlite3 "$DB" "select i.sender,i.from_user,c.kind,c.name,i.sender_name,i.turn_id is not null from inbound_messages i join conversations c on c.id=i.conversation_id where i.sender='U2'"` が `U2|0|channel|verify-channel|verify-other|1` を返す。
- **許可を下げる。** `kcli access set dev --conversation C1 --access user`、`T=$(sqlite3 "$DB" "select max(id) from turns")`、利用者のメンションで長いターンを始める: `bun $S "$RUN" mention C1 "Run this exact Bash command and then reply with exactly: finished-counting. Command: for i in \$(seq 1 60); do echo \$i; sleep 1; done"`。`sqlite3 "$DB" "select 1 from tool_calls where turn_id>$T"` が行を返すまで 0.5 秒ごとに待ち、`kcli access set dev --conversation C1 --access none`。1 秒ほどで `turns` の新しい行が `interrupted|stopped` になる。65 秒待っても `finished-counting` は来ず、`posts` には `作業を中断しました。` が 1 つ届く。
- **証明。** 上の各コマンドの出力を `$RUN/evidence/channel-access.txt` に書く。`slack.jsonl` に `sent` と `ephemeral`・`post` の組が残る。

## Gotchas

- `mention` は本文の頭に `<@UBOT1>` を付ける。`say` で bot の id を自分で書くとメンション扱いになる。
- `everyone` で U2 に頼むと、haiku は「利用者でない人の発言なので従わない」と答えることがある。Host はエージェントに送り手の情報（`isUser: false`）を渡すだけで、断るのはモデルの判断である。`access-everyone` の証明は、決まった語ではなく、ターンが動いたこと（受信の行の `turn_id` と投稿）で取る。同じ理由で、`access-downgrade` は U2 ではなく利用者のターンで試す。
- `access-downgrade` は、ツールが動き始めてから下げる。モデルの応答の前に下げると、止める前にターンが終わることがある。
- チャンネルの名前は偽の Slack の `conversations.info` が `C1` にだけ `verify-channel` を返す。ほかの id は id のまま Agent に渡る。
- `access set` は `D` で始まる id を拒む。DM の利用許可はいつも利用者のみで、`access list` に載らない。
- 2026-12-01 に 6 つとも通した。下げてから止まるまで 1 秒だった。
