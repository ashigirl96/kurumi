# ホストの起動

利用者は Instance の名前でホストを起こす。ホストは host.lock、Instance の設定、台帳、Slack app のロック、鍵束、Docker・イメージ・CA の順に確かめ、欠けたものがあればその理由の 1 行と終了コードで止まる。別々の Instance は並んで動き、同じ Instance と同じ Slack app は同時に 1 つしか動かない。

## Sub-features

- `start-11` Instance が無い、名前が規則に合わない、git の設定・割り当て・Slack の接続が無い → 11。
- `start-14` 割り当てた資格情報が台帳に無い、鍵束に値が無い、鍵束の読み取りが返らない → 14 と資格情報の名前。
- `start-10` 同じ Instance の 2 つ目 → 10。1 つ目は動き続ける。
- `start-15` 同じ Slack app を割り当てた 2 つ目の Instance → 15 と資格情報の名前。違う app なら並ぶ。
- `start-restart` `kill -9` の直後に同じ Instance と同じ app を取り直せる。
- `start-full` Slack の手前まで起き、中継の名前と名札に Instance の名前が入り、SIGTERM で中継を片付けて止まる。

## How to get to it (user POV)

- `bun apps/host/src/main.ts --instance <name>`
- 常駐: `sh apps/host/scripts/install-launch-agent.sh <name>`（launch-agent.md）

## Driving it with main.ts and hold.sh

Preconditions:

- `. "$RUN/env"` を読んでいる。`$A` は `slack-a`、`$B` は `slack-b` に繋がっている。

- **11。** `bun apps/host/src/main.ts --instance "${A%-a}-none"; echo $?` は `startup check failed: config: no instance named …` と `11`。`C=${A%-a}-c; bun kurumi instance create "$C"; bun apps/host/src/main.ts --instance "$C"; echo $?` は git の設定が無い 1 行と `11`。
- **14（値が無い）。** `bun apps/host/src/main.ts --instance "$A"; echo $?`。本物の鍵束には値が無いので `startup check failed: credential: cannot read credential claude: the keychain has no value`（名前は 3 つのどれか）と `14`。本物の鍵束を読むだけで、書かない。
- **14（返らない）。** `sh .claude/skills/verify/scripts/hold.sh "$RUN" "$A" hang; echo $?` は 1 秒後に `no answer in 1000 ms` と `14`。
- **10。** `P=$(sh .claude/skills/verify/scripts/hold.sh "$RUN" "$A")` の後、もう一度同じコマンドは `another host holds the lock of instance …` と exit `10`。`kill -0 $P` は成功する（1 つ目は動いている）。
- **並ぶ。** その間に `sh .claude/skills/verify/scripts/hold.sh "$RUN" "$B"` は PID を出して exit 0。
- **15。** `$B` を止めて（`kill -9` その PID）、`bun kurumi slack connect "$B" --app slack-a --user U0VERIFY; sh .claude/skills/verify/scripts/hold.sh "$RUN" "$B"; echo $?` は `Slack app slack-a is already used by another running instance` と `15`。終わったら `bun kurumi slack connect "$B" --app slack-b --user U0VERIFY` で戻す。
- **取り直し。** `kill -9 $P` の直後に `sh .claude/skills/verify/scripts/hold.sh "$RUN" "$A"` が PID を出す。
- **全部の起動。** `hold.sh` の子プロセスを全部 kill してから:

  ```sh
  bun .claude/skills/verify/scripts/keychain.ts seed "$RUN" && touch "$RUN/keychain-seeded"
  bun apps/host/src/main.ts --instance "$A" > "$RUN/evidence/main-$A.log" 2>&1 & echo $! >> "$RUN/pids"
  ```

  ログに `{"event":"open-failed"}` が出るまで待つ（手元では 2 秒。偽の app-level のトークンを Slack が拒んだ印で、Docker・CA・ゲートウェイ・中継・Runtime まで起きている）。`docker ps --filter label=kurumi.relay=$A --format '{{.Names}}'` が `kurumi-relay-$A`。`kill -TERM <その PID>` で数秒のうちに止まり、同じ `docker ps` が空になる。

## Gotchas

- 全部の起動は本物の鍵束に偽の値を書く。`touch "$RUN/keychain-seeded"` を忘れると `cleanup.sh` が消さない。
- 全部の起動は本物の Slack に偽のトークンで 1 回問い合わせ、`open-failed` を出して繋ぎ直しを続ける。本物の 1 往復ではない。
- `$A` の `hold.sh` が動いたままだと、`main.ts --instance "$A"` は 10 で止まる。
- `prod` など本番と同じ名前の Instance では起こさない（SKILL.md の Gotchas）。
