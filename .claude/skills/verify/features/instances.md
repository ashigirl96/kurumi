# Instance

利用者は、名前を付けて Instance を作り、別の Instance から Agent の設定を写して作り、一覧で動いているかを見て、設定を表示し、止まっている Instance を消す。動いている Instance は消せない。

## Sub-features

- `inst-create` 置き場所・DB・既定の Agent `kurumi` のディレクトリと空の指示のファイルを作る。
- `inst-from` `--from` で Agent の設定・割り当て・指示のファイルを写し、Slack の接続・作業場所・Session は写さない。
- `inst-list` 名前と `running` / `stopped` を出す。
- `inst-show` Agent の設定・割り当て（資格情報の名前）・Slack の接続を出す。
- `inst-remove` 止まっている Instance を消し、動いている Instance と規則に合わない名前を拒む。

## How to get to it (user POV)

- `bun kurumi instance create <name> [--from <instance>]`
- `bun kurumi instance list`
- `bun kurumi instance show <name>`
- `bun kurumi instance remove <name>`

## Driving it with bun kurumi

Preconditions:

- `. "$RUN/env"` を読んでいる。`$A` と `$B` がある。
- 新しく作る Instance の名前は `${A%-a}-c` のように run の乱数を含める。

- **作成。** `C=${A%-a}-c; bun kurumi instance create "$C"`。exit 0、`created …`。`ls -R "$KURUMI_HOME/instances/$C"` に `kurumi.db`、`ca/`、`logs/`、`agents/kurumi/instructions.md`（空）がある。`bun kurumi instance show "$C"` は `model: -`、`git: - <->`、`slack: not connected`。
- **拒否。** `bun kurumi instance create Bad_Name` と、もう一度の `bun kurumi instance create "$C"` は exit 1。
- **`--from`。** `echo 'verify instructions' > "$KURUMI_HOME/instances/$A/agents/kurumi/instructions.md"; D=${A%-a}-d; bun kurumi instance create "$D" --from "$A"`。exit 0。`instance show "$D"` は `$A` と同じ git の設定と `model credential: claude`・`github credential: gh` を出し、`slack: not connected`。`cat "$KURUMI_HOME/instances/$D/agents/kurumi/instructions.md"` は `verify instructions`。`--from` に無い名前を渡すと exit 1 で、置き場所は作られない。
- **一覧。** `P=$(sh .claude/skills/verify/scripts/hold.sh "$RUN" "$A"); bun kurumi instance list`。`$A	running`、ほかは `stopped`。
- **動いている Instance の削除。** `bun kurumi instance remove "$A"` は exit 1（`is running`）で、`$KURUMI_HOME/instances/$A` は残る。`kill -9 $P` の後に同じコマンドは exit 0 で、置き場所が消え、`instance list` から消える。
- **外を指す名前。** `bun kurumi instance remove ..` と `bun kurumi instance remove .` は exit 1。`ls "$KURUMI_HOME"` に `credentials.json` と `instances/` が残る。

## Gotchas

- `instances/` に `.DS_Store` のようなファイルがあると `instance list` が exit 1 になる（#32）。確かめる前に `ls -a "$KURUMI_HOME/instances"` を見る。
- `instance remove` は本物の置き場所を消す。`KURUMI_HOME` を立てているか、`doctor.sh "$RUN"` で確かめてから流す。
