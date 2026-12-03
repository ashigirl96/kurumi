# DM の 1 往復

利用者が Agent の bot に Slack の DM を送ると、Host がその発言を保存し、コンテナの中の Claude Code で 1 ターンを動かし、返事を投稿する。DM は利用許可の表に載らず、いつも利用者の発言だけで動く。型の既定は `threads` なので、返事は DM の発言の下のスレッドに出て、そのスレッドの次の発言は、同じ Session の続きとして答える。ターンの間、Host は DM の発言に作業中の表示（Working Indicator）を出し、終わると消す。

## Sub-features

- `dm-reply` 利用者の DM に、その発言の下のスレッドで返事が届く。
- `dm-resume` 同じスレッドの 2 つ目の発言が前の内容を覚えている。
- `dm-other-user` 利用者でない人の DM は保存されず、返事も無い。
- `dm-gateway` モデルへの呼び出しが Credential Gateway で資格情報を差し込まれて通る。
- `dm-indicator` ターンの間、DM の発言に作業中の表示が出て、終わると消える。

## How to get to it (user POV)

- Slack で bot との DM を開き、文を送る。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run。DM `D1` に Session が無い。

- **返事を受ける。** 利用者が DM を送る。`bun $S "$RUN" dm "Reply with exactly the single word pong and nothing else."` の後に `bun $S "$RUN" wait pong`。`{"channel":"D1","ts":"...","thread_ts":"<DM の発言の ts>","text":"pong"}` とタブの後に待った秒数が出る（`thread_ts` が付く）。
- **保存とターンを見る。** `sqlite3 -header "$RUN/home/kurumi.db" "select c.room,i.sender,i.from_user,c.kind,i.outcome,i.turn_id from inbound_messages i join conversations c on c.id=i.conversation_id; select id,state from turns; select kind,state,body from outbound_messages;"`。受信は `D1|U1|1|dm|answered|1`、ターン 1 は `completed`（直後は `closing`）、送信は `final|delivered|pong`。
- **ゲートウェイを見る。** `sqlite3 "$RUN/home/kurumi.db" "select route,connection_name,host,method,path,outcome,status from gateway_requests where host = 'api.anthropic.com' and status = 200"`。`cli|verify-model|api.anthropic.com|POST|/v1/messages|sent|200` の行がある。
- **作業中の表示。** `bun $S "$RUN" statuses` が、`turns.indicator_anchor`（DM の発言の ts）に `{"channel":"D1","thread_ts":"<ts>","status":"processing"}` と `"status":"active"` をこの順に出す。
- **続きを覚えている。** `M=$(sqlite3 "$RUN/home/kurumi.db" "select platform_message_id from inbound_messages where body like '%single word pong%'")`、`N=$(bun $S "$RUN" posts | wc -l | tr -d ' ')`、`bun $S "$RUN" dm "What single word did you reply with last time? Answer with that word only." --thread $M`、`bun $S "$RUN" wait pong --since $N`。`pong` が `thread_ts` が `$M` の投稿で返り、`select c.thread_root,s.status from sessions s join conversations c on c.id=s.conversation_id where c.room='D1'` は `$M|active` の 1 行のまま。
- **ほかの人の DM。** `N=...` で数を控え、`bun $S "$RUN" dm "Reply with exactly the word zebra" --user U2`、10 秒待って `bun $S "$RUN" posts --since $N` が空。`inbound_messages` に `U2` の行が無く、`select count(*) from turns where maintenance is null` も増えない。
- **証明。** `slack.jsonl` の `sent`→`ack`→`post` の組と、上の DB の出力を `$RUN/evidence/dm-turn.txt` に書く。

## Gotchas

- `wait` は過去の投稿も見るので、2 つ目からは必ず `--since` を付ける。
- `turns.state` はターンの片付けの間 `closing` で、数百ミリ秒後に `completed` になる。`inbound_messages.outcome` も返事の直後は空で、少し後に `answered` になる。返事が届いてから 1 秒ほど待って DB を見る。
- `gateway_requests` に `route = 'egress'` で出る Anthropic でも GitHub でもない宛先は、トークンの属する組織が配る OpenTelemetry の送り先で、異常ではない。ターンの後の同じ宛先の `"kind":"deny","status":407` は、取り消した token で来た遠隔計測を拒んだ跡である。
- 利用者でない人の DM も Host は ack するので、`slack.jsonl` に `ack` があることは動いた証明にならない。
- 新しい run では、最初の DM の 1 分ほど後に Memory の整理のターン（`turns.maintenance = 'memory'`）が 1 つ足される。`turns` を数えるときは `maintenance is null` で絞る。
- 2026-12-04 に 5 つとも通した（haiku で 1 ターン 2 秒）。
