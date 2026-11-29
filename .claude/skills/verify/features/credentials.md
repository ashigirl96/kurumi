# 資格情報

利用者は、モデルのトークン・GitHub の PAT・Slack app を名前を付けて台帳に登録し、一覧で名前・種類・日付・期限・値があるかを見て、値を作り直し、消す。値は鍵束に入り、画面にも引数にも出ない。

## Sub-features

- `cred-add` 名前と種類と任意の期限で登録する。値は標準入力か画面に出ない入力から受ける。
- `cred-reject` 空の値、頭の合わない値、規則に合わない名前、同じ名前の 2 つ目を拒む。
- `cred-list` 名前・種類・登録日・更新日・期限・状態（`ok` / `missing`）を出し、値は出さない。
- `cred-replace` id と名前を保ったまま値を替え、更新日を進める。
- `cred-remove` 鍵束と台帳の両方から消す。
- `cred-slack` Slack app の重複と、目印の変わる作り直しを拒む。

## How to get to it (user POV)

- `bun kurumi credential add <name> --kind model|github|slack [--expires YYYY-MM-DD]`
- `bun kurumi credential list`
- `bun kurumi credential replace <name>`
- `bun kurumi credential remove <name>`

## Driving it with bun kurumi

Preconditions:

- `. "$RUN/env"` を読んでいる。台帳には `sandbox.sh` の 4 つがある。
- `cred-add`・`cred-replace`・`cred-remove` は本物の鍵束（service `kurumi`）に書く。名前は `verify-` で始め、最後に必ず `credential remove` で消す。

- **一覧。** `bun kurumi credential list`。exit 0。4 行が `名前<TAB>種類<TAB>登録日<TAB>更新日<TAB>期限<TAB>状態` で出る。4 つとも鍵束に値が無いので状態は `missing`（本物の鍵束を読んでいる証拠）。値の文字列（`sk-ant-oat-verify` など）はどこにも出ない。
- **登録。** `printf 'sk-ant-oat-verify-add\n' | bun kurumi credential add verify-model --kind model --expires 2027-01-31`。exit 0、`added verify-model (model)`。`credential list` に `verify-model	model	…	2027-01-31	ok` が増える。
- **拒否。** 次はどれも exit 1 で、台帳の行は増えない: `printf '\n' | bun kurumi credential add verify-empty --kind model`（空）、`printf 'ghp_x\n' | bun kurumi credential add verify-gh --kind github`（頭が `github_pat_` でない）、`printf 'sk-ant-oat-x\n' | bun kurumi credential add Bad_Name --kind model`（名前の規則）、`printf 'sk-ant-oat-x\n' | bun kurumi credential add verify-model --kind model`（同じ名前で値がある）。値を引数で渡す `bun kurumi credential add x --kind model sk-ant-oat-x` は exit 2。
- **作り直し。** `printf 'sk-ant-oat-verify-new\n' | bun kurumi credential replace verify-model`。exit 0。`jq '.credentials[] | select(.name=="verify-model")' "$KURUMI_HOME/credentials.json"` の `id` と `createdAt` は前と同じで、`updatedAt` が進む。
- **削除。** `bun kurumi credential remove verify-model`。exit 0。`credential list` から消え、`bun -e "console.log(await Bun.secrets.get({service:'kurumi',name:'<id>'}))"` が `null`。

## Gotchas

- `--kind slack` の登録と作り直しは、本物の Slack に `auth.test` と `apps.connections.open` を送る。偽のトークンでは exit 1。`cred-slack` は本物の開発用の app のトークンでしか流せない。無ければ未確認と報告する。
- 途中で落ちた登録（台帳にあり値が無い）は、同じ `credential add` を流し直すと完了する。`sandbox.sh` の 4 つは値が無い状態なので、同じ名前で `add` すると完了扱いになり、本物の鍵束に値が入る。後で `credential remove` で消す。
- 登録の途中で消し忘れた本物の鍵束の項目は、`cleanup.sh` では消えない（`keys.json` に無いため）。`credential remove` で消す。
