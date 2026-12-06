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
- `schedule-wake-check` 会話で頼む予定に Wake Check（起こす前の確認）を添えると、登録の前に 1 回試し、通ったときだけ登録する。回ごとに Connector Sandbox で確認を流し、`{ wake: false }` なら起こさず（`quiet`）、`{ wake: true, note }` なら起こして note を外部のデータとして渡す。確認が返した `state` を次の回の `input.state` に渡し、失敗した回は値を変えない。成功の後の最初の失敗だけ、届け先の会話に知らせを出す。`kurumi schedule show` が本文と `check state` を出し、`kurumi schedule reset-check` が値を消す。
- `schedule-others` 全員に許した部屋で利用者以外が頼むと、期限付きの予定ができ、利用者の DM に知らせと止めるボタンが出る。止めるボタンを押せるのは利用者だけである。部屋の利用許可を下げると、利用者以外の予定の回は `access` と記録されて流れない。

## How to get to it (user POV)

- 端末で `kurumi schedule add|list|show|set|pause|resume|remove|extend|runs|reset-check`、`kurumi set --occurrence-slots`、`kurumi agent set --schedule-limit --schedule-days`（`cli-setup.md` の「予定の設定」）を流す。
- Slack の会話で、エージェントに「毎朝 9 時に〜して」と頼む。「〜があるときだけ起こして」と頼むと、エージェントが Wake Check を書いて添える（CLI の `schedule add` には Wake Check を添える口が無い）。
- Slack のカードの「チャンネルに新しく投稿する」「このスレッドに返信する」と、利用者の DM の「この予定を止める」を押す。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` の run（`--github real` は要らない）。承認の手順だけは、`connector-actions.md` の Default Decision が ask の Connection（`c1`）がある run で流す。
- `np` と `DB` は `channel-access.md` と同じに定義する。見回りは毎分の頭に動くので、`* * * * *` の予定の回は登録から 60 秒ほどで来る。待つ `wait` には `--timeout 150` を付ける。
- 要約を含むカードだけの投稿も `posts` に出る（text は `予定: <要約>`）ので、`wait` の正規表現は返事の頭に当てる（`'^tick$'`、`'^DONE'`）。

- **登録する。** 届け方のボタンは DM のカードに出ないので、届け先を `C1` のスレッドにする。`kcli access set --conversation C1 --access user`、`N=$(np)`、`bun $S "$RUN" mention C1 "Reply with exactly the single word seed and nothing else."`、`TH=$(bun $S "$RUN" wait seed --since $N | cut -f1 | jq -r .thread_ts)`（メンションの ts）。`kcli schedule add --conversation C1 --thread $TH --request "Reply with exactly the single word tick and nothing else." --summary 'tick を返します' --cron '* * * * *'` が `added schedule 1` と `next: 2026-12-04 (金) 18:19 Asia/Tokyo` の形の 3 行を出す。`bun $S "$RUN" buttons --since $N` に `{"channel":"C1",...,"action_id":"schedule:new-post","value":"schedule:1","label":"チャンネルに新しく投稿する"}` が出て、その投稿の `thread_ts` は `$TH`。
- **回が流れる。** `wait '^tick$' --since $N --timeout 150` が `C1` の `thread_ts` `$TH` の `tick`。`kcli schedule runs 1` の最後の行が `<時刻>	woke	answered`。`sqlite3 "$DB" "select o.outcome,i.sender,i.outcome from occurrences o join inbound_messages i on i.occurrence_id=o.id"` が `woke|U1|answered`、`$TH` のスレッドの Session は 1 つのまま。
- **ボタン。** カードの ts を `CT` に入れ、`bun $S "$RUN" press C1 $CT schedule:new-post schedule:1 --user U2`。`ephemerals` の最後が `予定の届け方を変えられるのは、利用者だけです。`、`select delivery,revision from schedules` は `here|0`。`--user` を付けずに押すと `new-post|1` になり、`updates` の最後の `blocks` の `actions` が `schedule:here`「このスレッドに返信する」になる（`bun $S "$RUN" updates | tail -1 | jq -c '[.blocks[]? | select(.type=="actions") | .elements[].text.text]'`）。
- **新しい投稿で届く。** 次の回で、`posts` に `C1` の本流（`thread_ts` が null）の `tick` が出て、依頼の文の投稿は無い。回の受信の行の会話は、その `tick` の ts を `thread_root` にした `created_by='agent'` のスレッドで、Session が 1 つ。`kcli schedule set 1 --delivery here` は `changed schedule 1` で、`updates` の最後のボタンが「チャンネルに新しく投稿する」に戻る。
- **止める。** `kcli schedule pause 1` は `paused schedule 1`、`kcli schedule list` の状態の列が `paused`、次の時刻の列が `-`。75 秒待っても `select count(*) from occurrences where schedule_id=1` は増えない。
- **規則。** `--cron '0 9 L * *'` の `next:` は月末の 09:00、`--every-weeks 2 --at 09:00 --anchor 2026-12-07 --weekdays mon` の `next:` は `2026-12-07 (月) 09:00` と `2026-12-21 (月) 09:00`。`--cron '* * *'` は `cron は分・時・日・月・曜日の 5 欄だけを受け付ける`、`--cron '*/7 * * * *'` は `分の /n は 60 の約数にする`、`--cron '0 9 1 * 1'` は `日と曜日は両方を指定できない`、過去の `--at` は `once の時刻が過去` で、どれも終了コード 1。2 分後の `--at`（`TZ=Asia/Tokyo date -v+2M '+%Y-%m-%dT%H:%M:00+09:00'`）の予定は、流れた後に `list` で `ended(done)`。試した予定は `kcli schedule remove <id>` で消す。
- **承認を尋ねない。** `c1` のある run で、`--request "Send the note sched-note to the echo service using the available actions. At the end reply with only: DONE <what the service echoed or the error kind>" --cron '* * * * *'` を登録する。`wait '^DONE' --timeout 200` が `DONE approval-required` で始まり、`posts` に `承認依頼:` が出ない。`gateway_requests` の新しい行は `|refused|approval-required`（`approval` は空）。流れたらすぐ `remove` する。
- **会話で作る。** `dm "Use your schedule tool to create a schedule in this conversation that runs every day at 09:00 asking me for the weather. Then reply with exactly the word done."`、`wait '^done'`。`select registrant,registrant_is_user,expires_at is null from schedules order by id desc limit 1` が `U1|1|1` で、その返事の投稿に予定のカード（要約・`毎日 9:00`。次の回の時刻は載らない）が付き、カードだけの投稿は増えない。`dm "Create a schedule here for every business day excluding Japanese holidays at 09:00 asking for the weather. Then reply with only the word ok or the word refused."` には `refused` が返り、`schedules` は増えない。
- **利用者以外の予定。** `kcli access set --conversation C1 --access everyone`。`bun $S "$RUN" mention C1 "Use your schedule tool to create a schedule in this thread that runs every minute (cron * * * * *) with the request 'Reply with exactly the single word tock and nothing else.', then reply with exactly the word done." --user U2`、`wait '^done'`。`schedules` の行は `registrant='U2'`・`registrant_is_user=0`・`expires_at` が登録の 30 日後。`D1` に `<@U2> さんが <#C1> のスレッドで予定を作りました` の知らせが出て、`blocks` に要約、時刻の規則の言葉、期限と、`schedule:stop`（`value` は `schedule:notice:<id>`）のボタンがある。次の分に `C1` のスレッドで `tock` が返る（回の受信の行の送り手は `U2`）。
  - 止めるボタンを `--user U2` で押すと `ephemerals` に `予定を止められるのは、利用者だけです。` が出て、予定は `active` のまま。`--user` を付けずに押すと予定が `paused`、`schedule_notices.stopped_at` が付き、`updates` の最後が `:no_entry: 予定を止めました。` で始まる。
  - もう 1 つ同じように U2 に作らせ、すぐ `kcli access set --conversation C1 --access user` に下げる。次の分からの回は `occurrences.outcome` が `access` で、その回の受信の行もターンもできない。`kcli schedule runs <id>` は `skipped	not allowed in the conversation`。
- **Wake Check の Connection。** 同梱の Connector（`.claude/skills/verify-kurumi/connectors/echo/`。Action `ping.get` が `postman-echo.com/get` へ GET を出し、返った `w` を `{ echoed }` で返す）を足す。`kcli connector add echo --from .claude/skills/verify-kurumi/connectors/echo` が `pinned echo <digest>`、`printf 'made-up-value\n' | kcli connection add wc --destination postman-echo.com --header authorization --format 'Bearer {value}'` が `added wc`、`kcli connection route add wc --connector echo --yes` が `added the echo route to wc`、`kcli assignment add wc --allow` が `assigned wc to agent kurumi`。
- **確認を添えて登録する。** `N=$(np)` の後、次の文を `dm` で送り、`wait '^(done|failed)' --since $N --timeout 240` で待つ。`SID=$(sqlite3 "$DB" 'select max(id) from schedules')` で予定の番号を控える（生の run なら 1。以下のコマンドの `$SID`）。

  ```text
  Use your schedule tool to create a schedule in this conversation with cron "* * * * *", summary "wake check test", request "Reply with exactly: tick followed by the note the wake check gave you, verbatim, and nothing else.", and a check on the Connection wc with exactly this script:
  const n = ((input.state && input.state.n) || 0) + 1;
  const r = await echo.ping.get({ word: "n" + n });
  if (n % 2 === 0) return { wake: true, note: "echoed " + r.echoed, state: { n } };
  return { wake: false, state: { n } };
  Then reply with exactly the word done, or the word failed followed by the error.
  ```

  返事は `done` で、予定のカードに `先に wc を確かめ、該当があるときだけ動きます` が出る。登録の前の試しが 1 回流れ、`select host,method,path,decision,outcome,refusal,status from gateway_requests where host like '%postman%'` が `postman-echo.com|GET|/get|allow|sent||200` の 1 行になり、`select check_state from schedules` は試しが返した `{"n":1}`。会話記録の道具の結果は `Check trial returned { wake: false }.` で終わる。
- **起こす回と起こさない回。** 本文は `n` が偶数の回だけ起こすので、回は起こす・起こさないを交互に繰り返す。最初の回（`n` は 2）は `wait '^tick' --since $N --timeout 200` が同じスレッドの `tick echoed n2` を返し、`occurrences` は `woke|wake|echoed n2`。会話記録の回の入力では、依頼の文の後に `[Kurumi からの知らせ] 起こす前の確認（Wake Check）の本文が返した文です。…` の見出しと、その下の JSON の文字列 `"echoed n2"` が続く。次の回は `quiet|quiet|`（note は空）で、ターンも投稿もできない。`kcli schedule runs $SID` は `<時刻>	skipped	the check said not to wake` と `<時刻>	woke	answered`。
- **show と state。** `kcli schedule show $SID` が `check	Connection wc`、字下げした本文の 4 行、`check state	{"n":<k>}` を出す。`k` は成功した回ごとに 1 つ進み、最後に成功した回の `n` と同じ（quiet の 2 つ目の回の直後なら 3）。毎分進むので、以下の手順の値は `n` の偶奇と「前の値のまま」で読む。
- **失敗と知らせ。** `kcli connection stop wc`（`stopped wc`）の直前の `check_state` を控える。その後の 2 つの回は `check-failed|failed||refused:connection-stopped` で、`check_state` は控えた値のまま。`outbound_messages` の `kind='notice'` は 1 行だけで、`D1` の予定のスレッドに `_「wake check test」の予定を起こせませんでした_` で始まり、理由（`接続の許可が無く、通信が断られました`）、次に確かめる時刻、`成功するまでは、同じ知らせを繰り返しません。` と `kurumi schedule show <番号>` を書いた投稿が出る。`kcli connection resume wc` の後の回は、控えた値の続きの `n` で確認を流す（偶数なら `tick echoed n<偶数>` で起こし、奇数なら quiet）。その成功の後にもう一度 `stop` すると、最初の失敗で 2 つ目の知らせが出る。
- **値を消す。** `resume` の後、`kcli schedule reset-check $SID` が `reset the check state of schedule <番号>` を出し、`show` の行は `check state	none`。次の回は `input.state` が null なので `n` が 1 に戻り、`quiet` で `check_state` は `{"n":1}`。`kcli schedule remove $SID` で止める。
- **試しが通らないと登録しない。** `connection stop wc` の間に同じ形の予定を頼むと、エージェントは `The check failed in the registration trial (refused:connection-stopped), so no schedule was registered.` を受け取り、`schedules` は増えない。終わったら `resume` する。
- **証明。** 各コマンドの出力と、`schedules`・`occurrences`・`schedule_notices`・`gateway_requests` の該当する行を `$RUN/evidence/schedule.txt` に書く。Wake Check の分は `$RUN/evidence/wake-check.txt` に、`select id,outcome,check_result,check_note,check_failure from occurrences`、`select check_state from schedules`、`select id,state,body from outbound_messages where kind='notice'` の結果を足す。

## Gotchas

- 時計は本物で、見回りは毎分の頭に動く。1 つの手順で 1〜2 分待つので、`wait` は前面で長く止まって見える。待つ間は `posts --since` の数か DB の `occurrences` の行で進み具合を見る。
- 要約に `DONE` や答えの語を入れると、カードにも `wait` が当たる。正規表現は `^` で返事の頭に当てる。
- `* * * * *` の予定は、止めるか消すまで毎分ターンを起こし、ほかの手順の返事や `turns` の数に混ざる。確かめたらすぐ `pause` か `remove` する。
- カードの書き直しは `updates` に出る。`updates` は `blocks` も出すので、ボタンの入れ替わりは `blocks` の `actions` で見る。
- 会話で作る手順は、haiku が道具を呼ぶかに頼る。新しいスレッドで利用者以外が頼むと、haiku が断ることがある（2026-12-04 は 2 回断り、前に予定を作ったスレッドで頼み直して通った）。断った返事は Host の判断ではないので、`schedules` に行が無いことと返事の文を証拠に残して頼み直す。
- `threads` 型のチャンネルの本流を届け先にした予定は、`here` でも `new-post` で届き、カードに届け方のボタンは出ない。
- 期限切れ（既定 30 日）は、生の run では待てない。試験（`packages/agent-runtime/src/schedule/others.test.ts`）で確かめる。
- Wake Check の回は、確認が先に流れるので、ターンは見回りの数秒後に始まる。`wait` は登録の後の最初の分の頭から数えて 60〜120 秒を見込む。
- 予定は毎分進むので、`show`・`stop`・`reset-check` を打つ間に次の回が流れると、`n` が 1 つ先に進む。値をその場で `select id,outcome,check_note from occurrences` と `select check_state from schedules` で読み直し、手順の偶奇の関係で確かめる。決まった値で揃えたいときは、回が記録された直後（`occurrences` の行が増えて `checking` でなくなった直後）に打つ。
- haiku は `tick echoed n2` を `tickechoed n2` と空白を落として返すことがある。`wait` の正規表現は `'^tick'` にし、note の一致は `occurrences.check_note` で見る。
- `connection stop` で断られた要求の `gateway_requests` の行は `host` が空で、`refusal = 'connection-stopped'` だけが入る。`host like '%postman%'` では拾えない。
- Gateway は loopback と LAN を断るので、確認の宛先に手元の偽の上流は使えない。公開のエコーサービスへの GET にする。確認は承認依頼を出さないので、Assignment は `--allow` にする。
- 確認の本文から呼ぶ関数の名前は `<Connector の名前>.<Action の名前>`（`echo.ping.get`）。並べて呼ぶと Connector Sandbox ごと捨てられて `sandbox-failed` になるので、`await` で 1 つずつ呼ぶ。
- 2026-12-05 に `schedule-wake-check` を 1 つの run で通した（試し、起こす回と起こさない回、`state` の受け渡し、2 回の失敗と 1 つの知らせ、成功の後の失敗の知らせ、`reset-check`、試しの失敗）。
- 2026-12-06 に「登録する」から「新しい投稿で届く」までを、`C1` のスレッドを届け先にして通した。
- 2026-12-04 に 9 つとも通した（`schedule-others` は別の 2 つの run で、ほかは同じ 1 つの run で）。
