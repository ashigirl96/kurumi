# チャンネルと利用許可

`threads` 型（チャンネルの既定）の本流では、Agent の bot へのメンションを含む発言でだけ動き、本流のメンションにはその発言の下のスレッドで、新しい Session が答える（スレッドは親の会話の利用許可に従う）。動いてよいか、誰の発言で動くかは、Agent と会話の組ごとの Access（利用許可）で決まる。値は `none`（未許可）、`user`（利用者のみ）、`everyone`（bot 以外の全員）。未許可の会話で bot がメンションされると、利用者と bot の DM（`D1`）に Access Request（利用許可の依頼）が出て、ボタンで決められる。変更は Host を再起動せずに次の発言から効き、許可を下げると走っているターンが止まる。`kcli style set` で `timeline` 型にすると、本流のメンションの無い発言にも本流で答える。どちらの型でも、加わったスレッドではメンションの無い発言にも答える。

## Sub-features

- `access-request` 未許可の会話でメンションすると、DM に依頼が 1 つ出る。待っている間のメンションでは増えない。Allow only me を押すと、残していたメンションに元のスレッドで答え、DM のボタンが消える。ほかの人のメンションでも依頼が出て、Allow only me では答えない。
- `access-deny` 依頼の Deny を押すと、利用許可は変わらず、残していたメンションに答えず、DM は「断りました」の文になる。次のメンションでは新しい依頼が出る。
- `access-user` `user` にすると、利用者のメンションに返事をする。
- `access-user-other` `user` の会話では、ほかの人のメンションに返事をせず、本流の発言として会話履歴に残すだけにする。
- `access-everyone` `everyone` にすると、ほかの人のメンションでもターンが動く。
- `access-no-mention` 本流のメンションの無い発言は、エージェントを起こさずに会話履歴に残す。
- `access-downgrade` 許可を下げると、走っているターンが 1 秒ほどで止まり、会話に「作業を中断しました。」が届く。
- `thread-joined` 答えたスレッドでは、メンションの無い発言にもそのスレッドで答える。加わっていないスレッドのメンションの無い発言は保存しない。
- `style-timeline` `timeline` 型の本流では、メンションの無い利用者の発言に本流（`thread_ts` なし）で答える。DM も同じ型を選べる（利用許可はいつも利用者のみ）。

## How to get to it (user POV)

- Slack のチャンネルで `@<bot>` を付けて発言する。
- Kurumi を動かすマシンで `kurumi access set [--agent <agent>] --conversation <id> --access none|user|everyone`、`kurumi access list`、`kurumi style set [--agent <agent>] --conversation <id> --style timeline|threads` を流す。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run。`kcli access list` が何も出さない。
- `np() { bun $S "$RUN" posts | wc -l | tr -d ' '; }` と `DB="$RUN/home/kurumi.db"` を定義する。

- **利用許可の依頼。** `N=$(np)`、`bun $S "$RUN" mention C1 "Reply with exactly the single word ping and nothing else."`、`bun $S "$RUN" wait 利用許可の依頼 --since $N`。`bun $S "$RUN" buttons --since $N` が `D1` の投稿に `access:deny`・`access:everyone`・`access:user` を出し、`C1` への投稿は増えない。続けて同じ会話でもう 1 回メンションしても、`buttons` の組は増えない。別の人（`--user U2`）が押しても何も起きない: `bun $S "$RUN" press D1 <ts> access:user <value> --user U2` の後も `kcli access list` は空。
- **利用者のみにする（ボタン）。** `bun $S "$RUN" press $(bun $S "$RUN" buttons --since $N | jq -r 'select(.action_id=="access:user") | "\(.channel) \(.ts) \(.action_id) \(.value)"' | tail -1)`。`kcli access list` が `kurumi	C1	user`。`wait ping --since $N` が `{"channel":"C1","ts":"...","thread_ts":"<最初のメンションの ts>","text":"ping"}`（残していたメンションに、本流のメンションと同じくスレッドで答える）。`bun $S "$RUN" updates` の最後が、`actions` ブロックの無い結果の文になる。もう一度押しても、`C1` への投稿は増えず、`updates` が同じ文でもう 1 つ増える。
- **ほかの人の依頼。** `kcli access set --conversation C1 --access none`、`bun $S "$RUN" mention C1 "say pong" --user U2`、`wait 利用許可の依頼` の後で `access:user` を押すと、`updates` の最後に `利用許可の外` を含む文が出て、`C1` への投稿は増えない。
- **断る。** `kcli access set --conversation C1 --access none`、`N=$(np)`、`bun $S "$RUN" mention C1 "deny me"`、`wait 利用許可の依頼 --since $N` の後で `access:deny` を押す。`updates` の最後が `` :no_entry: <@U1> が断りました。<#C1> では Agent `kurumi` を使えません。 ``、`kcli access list` は空のまま、`sqlite3 "$DB" "select answer from access_requests order by id desc limit 1"` が `denied`。もう一度メンションすると、新しい依頼が出る（「ほかの人の依頼」で Allow only me を押すと `C1` は `user` になるので、この手順の前に `none` に戻す）。
- **利用者のみにする（CLI）。** `kcli access set --conversation C1 --access user`。出力は `access of agent kurumi in C1: user`。`kcli access list` が `kurumi	C1	user`。
- **ほかの人のメンション。** `N=$(np)`、`bun $S "$RUN" mention C1 "Reply with exactly the word zebra" --user U2`、10 秒待って `posts --since $N` が空。`sqlite3 "$DB" "select wakes, turn_id is null from inbound_messages where sender = 'U2'"` が `0|1`（起こさずに残した行）。
- **メンションなし。** `bun $S "$RUN" say C1 "Reply with exactly the word kiwi"`、3 秒待って `sqlite3 "$DB" "select count(*), sum(wakes) from inbound_messages where body like '%kiwi%'"` が `1|0`。`posts` は増えない。
- **加わったスレッド。** `M=$(sqlite3 "$DB" "select platform_message_id from inbound_messages where body like '%single word ping%'")`、`N=$(np)`、`bun $S "$RUN" say C1 "Reply with exactly the word plum" --thread $M`、`wait plum --since $N` の `thread_ts` が `$M`。メンションなしの kiwi の ts で `say C1 "Reply with exactly the word fig" --thread <その ts>` を送ると、3 秒後も `inbound_messages` に `fig` の行が無い。
- **全員にする。** `kcli access set --conversation C1 --access everyone`、`N=$(np)`、同じ U2 のメンションを送り、`bun $S "$RUN" wait . --since $N`。投稿が来て、`sqlite3 "$DB" "select i.sender,i.from_user,c.kind,c.name,i.sender_name,i.turn_id is not null from inbound_messages i join conversations c on c.id=i.conversation_id where i.sender='U2'"` に `U2|0|channel|verify-channel|verify-other|1` の行がある（前の手順で本流に残した `…|0` の行も並ぶ）。
- **型を変える。** `kcli style set --conversation D1 --style timeline`（出力は `style of agent kurumi in D1: timeline`）の後に `N=$(np)`、`bun $S "$RUN" dm "Reply with exactly the word lime"`、`wait lime --since $N` に `thread_ts` が無い。終わったら `kcli style set --conversation D1 --style threads` に戻す。`--style bogus` は `--style must be timeline|threads` と終了コード 2。`kcli access set --conversation C1 --access user`、`kcli style set --conversation C1 --style timeline`（出力は `style of agent kurumi in C1: timeline`）、待たずに `N=$(np)`、`bun $S "$RUN" say C1 "Reply with exactly the word mango"`、`wait mango --since $N` に `thread_ts` が無い。終わったら `kcli style set --conversation C1 --style threads` に戻す。
- **許可を下げる。** `kcli access set --conversation C1 --access user`、`T=$(sqlite3 "$DB" "select max(id) from turns")`、利用者のメンションで長いターンを始める: `bun $S "$RUN" mention C1 "Run this exact Bash command and then reply with exactly: finished-counting. Command: for i in \$(seq 1 60); do echo \$i; sleep 1; done"`。`sqlite3 "$DB" "select 1 from tool_calls where turn_id>$T"` が行を返すまで 0.5 秒ごとに待ち、`kcli access set --conversation C1 --access none`。1 秒ほどで `turns` の新しい行が `interrupted|stopped` になる。65 秒待っても `finished-counting` は来ず、`posts` には `作業を中断しました。` が 1 つ届く。
- **証明。** 上の各コマンドの出力を `$RUN/evidence/channel-access.txt` に書く。`slack.jsonl` に `sent` と `press`・`post`・`update` の組が残る。

## Gotchas

- `mention` は本文の頭に `<@UBOT1>` を付ける。`say` で bot の id を自分で書くとメンション扱いになる。
- `everyone` で U2 に頼むと、haiku は「利用者でない人の発言なので従わない」と答えることがある。Host はエージェントに送り手の情報（`isUser`・`allowed`）を渡すだけで、断るのはモデルの判断である。`skip_reply` で返事を見送ることもあり、そのとき `inbound_messages.outcome` は `skipped` になる。`access-everyone` の証明は、決まった語ではなく、ターンが動いたこと（受信の行の `turn_id` と投稿）で取る。同じ理由で、`access-downgrade` は U2 ではなく利用者のターンで試す。
- `access-downgrade` は、ツールが動き始めてから下げる。モデルの応答の前に下げると、止める前にターンが終わることがある。
- チャンネルの名前は偽の Slack の `conversations.info` が `C1` にだけ `verify-channel` を返す。ほかの id は id のまま Agent に渡る。
- `access set` は `D` で始まる id を拒む。DM の利用許可はいつも利用者のみで、`access list` に載らない。`style set` は `D` の id を受け付ける。
- 許可を `everyone` から `user` に下げた直後に、待たずに利用者が話しかけても、そのターンは止まらずに `completed` になる。待つ必要はない。
- `timeline` 型の返事は、前に本流に残したメンションの無い発言（kiwi）にも答えることがある（`kiwi\n\nmango`）。`wait mango` は当たるので、決まった語の一致で見る。
- 2026-12-04 に 9 つとも通した。下げてから止まるまで 1 秒だった。
