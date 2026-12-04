# Memory の整理と控え

Agent の記憶（作業場所の `memory/`）は、毎晩 3 時を過ぎると、Host が控えを取ってから保守のターンで整理する。一度も整理していない Agent は、会話の履歴ができた後の最初の見回り（1 分ごと）で整理する。利用者は管理の CLI で控えを一覧し、控えに戻せる。戻す前の記憶も控えに残る。

## Sub-features

- `memory-consolidate` 履歴ができると、保守のターン（`turns.maintenance = 'memory'`）が走り、`memory_consolidations` に控えの名前と結果の行が残る。
- `memory-backups` `kcli memory backups` が控えの名前を古い順に出す。
- `memory-restore` `kcli memory restore` が記憶を控えの中身に入れ替え、入れ替える前の記憶を新しい控えに残す。無い控えの名前は拒む。

## How to get to it (user POV)

- Kurumi を動かすマシンで `kurumi memory backups [--agent <agent>]` と `kurumi memory restore [--agent <agent>] --backup <name>` を流す。
- 整理は利用者の操作なしに夜に走る。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` の run で、`dm-turn` の「返事を受ける」を 1 度通した。
- `DB="$RUN/home/kurumi.db"`、`AG="$RUN/home/agents/kurumi"` を定義する。

- **整理が走る。** DM の返事から 1〜2 分待つ。`sqlite3 "$DB" "select agent,backup,outcome from memory_consolidations"` が `kurumi|<控えの名前>|merged`、`sqlite3 "$DB" "select state from turns where maintenance = 'memory'"` が `completed`。`ls "$AG/memory-backups"` に同じ名前の dir がある。
- **一覧。** `kcli memory backups` が控えの名前（`20261203T093828385Z` の形）を 1 行出し、終了コード 0。
- **戻す。** `mkdir -p "$AG/work/memory"`、`echo junk > "$AG/work/memory/verify-junk.md"`、`kcli memory restore --backup <最初の控え>`。出力は `restored the memory of kurumi from <控え>; the memory before it is kept as <新しい控え>`。`ls -A "$AG/work/memory"` が空になり、`ls -A "$AG/memory-backups/<新しい控え>"` に `verify-junk.md` がある。`kcli memory backups` は 2 行。
- **無い控え。** `kcli memory restore --backup nope`。`no backup named nope` と終了コード 1。
- **証明。** 上の出力と `memory_consolidations` の行を `$RUN/evidence/memory.txt` に書く。

## Gotchas

- 新しい run の記憶は空なので、最初の控えも空である。戻しが中身を入れ替えることは、上のように記憶に印を置いてから確かめる。
- 記憶は `$AG/work/memory` にあり、整理の前は dir が無い。
- 保守のターンは投稿しない。`posts` ではなく `turns` と `memory_consolidations` で見る。
- 控えは 14 回分を残す。`memory-backups/` はコンテナに mount されず、エージェントは届かない。
- 整理に渡す会話履歴は、親の会話の利用許可の中の受信と、エージェントの返事と途中経過（`outbound_messages.kind` が `final` か `progress`）だけである。カードや中断の知らせ（`notice`・`schedule`・`schedule-refresh`）は入らない。DM の利用許可はいつも利用者のみなので、`dm-turn` の DM で履歴ができる。
- `memory_consolidations.outcome` は `merged` のほかに、整理の結果と元の記憶がぶつかった `conflicted` と、整理のターンが失敗した `failed` がある。この手順で見るのは `merged` である。
- 見回りは毎分の頭に動くので、整理が始まるのは DM の後 0〜60 秒とターンの時間の後になる。
- 2026-12-04 に 3 つとも通した（DM の 30 秒後に整理が始まり、5 秒で終わった）。
