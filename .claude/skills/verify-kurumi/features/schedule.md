# 予定

利用者は、会話の中でエージェントに頼むか CLI で、Schedule（予定）を登録する。登録すると、届け先の会話に Schedule Card（予定のカード）が出る。エージェントが登録したときは、その返事とカードが 1 つの投稿になる。時刻が来るたびに Host が Occurrence（予定の回）を記録し、登録した人の依頼として届け先の会話でエージェントを起こす。予定の回のターンは承認依頼を出さない。全員に許した部屋では、利用者以外の人も予定を作れ、利用者の DM に知らせと止めるボタンが出る。

## Sub-features

- `schedule-add` `kurumi schedule add` で登録すると、`added schedule <id>` と次の 3 回（1 回限りは 1 回）を予定の時刻帯で出し、届け先の会話にカードだけの投稿を出す（`--summary` が要る）。
- `schedule-rules` 時刻の規則は `--at`（時差付きの 1 回限り）、`--cron`（5 欄。`L`・`5#L`・`2#2` を読む）、`--every-days`・`--every-weeks`（`--at HH:MM --anchor YYYY-MM-DD [--weekdays mon,...]`）。5 欄でない式、60 の約数でない分の `/n`、日と曜日の両方、過去の `--at` を理由付きで断る。
- `schedule-occurrence` 時刻が来ると、届け先のスレッドで同じ Session の続きとして答える。`kurumi schedule runs <id>` が回ごとの結果を出す。1 回限りの予定は流れた後に `ended(done)` になる。
- `schedule-buttons` カードのボタンで届け方を `here` と `new-post` の間で変える。押せるのは利用者だけで、ほかの人には本人にだけ見える文で断る。変えると同じ投稿を書き直し、ボタンと「届け先: 」の行が入れ替わる。DM のカードと、DM に出たチャンネルの予定のカードにはボタンが出ない。`kurumi schedule set --delivery` でも変わる。
- `schedule-new-post` `new-post` の回は、依頼の文を投稿せず、エージェントの答えを親の会話の本流へ新しく投稿する。その投稿のスレッドへの返信は、同じ Session が受ける。
- `schedule-pause` `kurumi schedule pause|resume|remove`。止めている間は回を記録しない。
- `schedule-unattended` 予定の回のターンは、承認の要る要求を承認依頼を出さずに断る（`approval-required`）。
- `schedule-agent-tools` 会話で頼むと、エージェントの道具で予定ができ、登録した人は Host がその発言の送り手から決める。表せない時刻（祝日を除く営業日など）は、別の規則にせずに断る。
- `schedule-others` 全員に許した部屋で利用者以外が頼むと、期限付きの予定ができ、利用者の DM に知らせと止めるボタンが出る。止めるボタンを押せるのは利用者だけである。部屋の利用許可を下げると、利用者以外の予定の回は `access` と記録されて流れない。

## How to get to it (user POV)

- 端末で `kurumi schedule add|list|set|pause|resume|remove|extend|runs`、`kurumi set --occurrence-slots`、`kurumi agent set --schedule-limit --schedule-days`（`cli-setup.md` の「予定の設定」）を流す。
- Slack の会話で、エージェントに「毎朝 9 時に〜して」と頼む。
- Slack のカードの「チャンネルに新しく投稿する」「このスレッドに返信する」と、利用者の DM の「この予定を止める」を押す。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` の run（`--github real` は要らない）。承認の手順だけは、`connector-actions.md` の Default Decision が ask の Connection（`c1`）がある run で流す。
- `np` と `DB` は `channel-access.md` と同じに定義する。見回りは毎分の頭に動くので、`* * * * *` の予定の回は登録から 60 秒ほどで来る。待つ `wait` には `--timeout 150` を付ける。
- 要約を含むカードだけの投稿も `posts` に出る（text は `予定: <要約>`）ので、`wait` の正規表現は返事の頭に当てる（`'^tick$'`、`'^DONE'`）。

- **登録する。** `N=$(np)`、`bun $S "$RUN" dm "Reply with exactly the single word seed and nothing else."`、`TH=$(bun $S "$RUN" wait seed --since $N | cut -f1 | jq -r .thread_ts)`。`kcli schedule add --conversation D1 --thread $TH --request "Reply with exactly the single word tick and nothing else." --summary 'tick を返します' --cron '* * * * *'` が `added schedule 1` と `next: 2026-12-04 (金) 18:19 Asia/Tokyo` の形の 3 行を出す。`bun $S "$RUN" buttons --since $N` に `{"channel":"D1",...,"action_id":"schedule:new-post","value":"schedule:1","label":"チャンネルに新しく投稿する"}` が出て、その投稿の `thread_ts` は `$TH`。
- **回が流れる。** `wait '^tick$' --since $N --timeout 150` が `thread_ts` `$TH` の `tick`。`kcli schedule runs 1` の最後の行が `<時刻>	woke	answered`。`sqlite3 "$DB" "select o.outcome,i.sender,i.outcome from occurrences o join inbound_messages i on i.occurrence_id=o.id"` が `woke|U1|answered`、`$TH` のスレッドの Session は 1 つのまま。
- **ボタン。** カードの ts を `CT` に入れ、`bun $S "$RUN" press D1 $CT schedule:new-post schedule:1 --user U2`。`ephemerals` の最後が `予定の届け方を変えられるのは、利用者だけです。`、`select delivery,revision from schedules` は `here|0`。`--user` を付けずに押すと `new-post|1` になり、`updates` の最後の `blocks` の `actions` が `schedule:here`「このスレッドに返信する」になる（`bun $S "$RUN" updates | tail -1 | jq -c '[.blocks[]? | select(.type=="actions") | .elements[].text.text]'`）。
- **新しい投稿で届く。** 次の回で、`posts` に `D1` の本流（`thread_ts` が null）の `tick` が出て、依頼の文の投稿は無い。回の受信の行の会話は、その `tick` の ts を `thread_root` にした `created_by='agent'` のスレッドで、Session が 1 つ。`kcli schedule set 1 --delivery here` は `changed schedule 1` で、`updates` の最後のボタンが「チャンネルに新しく投稿する」に戻る。
- **止める。** `kcli schedule pause 1` は `paused schedule 1`、`kcli schedule list` の状態の列が `paused`、次の時刻の列が `-`。75 秒待っても `select count(*) from occurrences where schedule_id=1` は増えない。
- **規則。** `--cron '0 9 L * *'` の `next:` は月末の 09:00、`--every-weeks 2 --at 09:00 --anchor 2026-12-07 --weekdays mon` の `next:` は `2026-12-07 (月) 09:00` と `2026-12-21 (月) 09:00`。`--cron '* * *'` は `cron は分・時・日・月・曜日の 5 欄だけを受け付ける`、`--cron '*/7 * * * *'` は `分の /n は 60 の約数にする`、`--cron '0 9 1 * 1'` は `日と曜日は両方を指定できない`、過去の `--at` は `once の時刻が過去` で、どれも終了コード 1。2 分後の `--at`（`TZ=Asia/Tokyo date -v+2M '+%Y-%m-%dT%H:%M:00+09:00'`）の予定は、流れた後に `list` で `ended(done)`。試した予定は `kcli schedule remove <id>` で消す。
- **承認を尋ねない。** `c1` のある run で、`--request "Send the note sched-note to the echo service using the available actions. At the end reply with only: DONE <what the service echoed or the error kind>" --cron '* * * * *'` を登録する。`wait '^DONE' --timeout 200` が `DONE approval-required` で始まり、`posts` に `承認依頼:` が出ない。`gateway_requests` の新しい行は `|refused|approval-required`（`approval` は空）。流れたらすぐ `remove` する。
- **会話で作る。** `dm "Use your schedule tool to create a schedule in this conversation that runs every day at 09:00 asking me for the weather. Then reply with exactly the word done."`、`wait '^done'`。`select registrant,registrant_is_user,expires_at is null from schedules order by id desc limit 1` が `U1|1|1` で、その返事の投稿に予定のカード（要約・`毎日 9:00`。次の回の時刻は載らない）が付き、カードだけの投稿は増えない。`dm "Create a schedule here for every business day excluding Japanese holidays at 09:00 asking for the weather. Then reply with only the word ok or the word refused."` には `refused` が返り、`schedules` は増えない。
- **利用者以外の予定。** `kcli access set --conversation C1 --access everyone`。`bun $S "$RUN" mention C1 "Use your schedule tool to create a schedule in this thread that runs every minute (cron * * * * *) with the request 'Reply with exactly the single word tock and nothing else.', then reply with exactly the word done." --user U2`、`wait '^done'`。`schedules` の行は `registrant='U2'`・`registrant_is_user=0`・`expires_at` が登録の 30 日後。`D1` に `<@U2> さんが <#C1> のスレッドで予定を作りました` の知らせが出て、`blocks` に要約、時刻の規則の言葉、期限と、`schedule:stop`（`value` は `schedule:notice:<id>`）のボタンがある。次の分に `C1` のスレッドで `tock` が返る（回の受信の行の送り手は `U2`）。
  - 止めるボタンを `--user U2` で押すと `ephemerals` に `予定を止められるのは、利用者だけです。` が出て、予定は `active` のまま。`--user` を付けずに押すと予定が `paused`、`schedule_notices.stopped_at` が付き、`updates` の最後が `:no_entry: 予定を止めました。` で始まる。
  - もう 1 つ同じように U2 に作らせ、すぐ `kcli access set --conversation C1 --access user` に下げる。次の分からの回は `occurrences.outcome` が `access` で、その回の受信の行もターンもできない。`kcli schedule runs <id>` は `skipped	not allowed in the conversation`。
- **証明。** 各コマンドの出力と、`schedules`・`occurrences`・`schedule_notices`・`gateway_requests` の該当する行を `$RUN/evidence/schedule.txt` に書く。

## Gotchas

- 時計は本物で、見回りは毎分の頭に動く。1 つの手順で 1〜2 分待つので、`wait` は前面で長く止まって見える。待つ間は `posts --since` の数か DB の `occurrences` の行で進み具合を見る。
- 要約に `DONE` や答えの語を入れると、カードにも `wait` が当たる。正規表現は `^` で返事の頭に当てる。
- `* * * * *` の予定は、止めるか消すまで毎分ターンを起こし、ほかの手順の返事や `turns` の数に混ざる。確かめたらすぐ `pause` か `remove` する。
- カードの書き直しは `updates` に出る。`updates` は `blocks` も出すので、ボタンの入れ替わりは `blocks` の `actions` で見る。
- 会話で作る手順は、haiku が道具を呼ぶかに頼る。新しいスレッドで利用者以外が頼むと、haiku が断ることがある（2026-12-04 は 2 回断り、前に予定を作ったスレッドで頼み直して通った）。断った返事は Host の判断ではないので、`schedules` に行が無いことと返事の文を証拠に残して頼み直す。
- `threads` 型のチャンネルの本流を届け先にした予定は、`here` でも `new-post` で届き、カードに届け方のボタンは出ない。
- 期限切れ（既定 30 日）は、生の run では待てない。試験（`packages/agent-runtime/src/schedule-others.test.ts`）で確かめる。
- 2026-12-04 に 9 つとも通した（`schedule-others` は別の 2 つの run で、ほかは同じ 1 つの run で）。
