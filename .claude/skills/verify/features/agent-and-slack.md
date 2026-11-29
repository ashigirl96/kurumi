# Agent の設定と Slack の接続

利用者は、Instance の Agent にモデル名・git の名前とメールアドレス・モデルと GitHub の資格情報を設定し、Instance の Slack の接続に Slack app の資格情報と依頼を受け付ける利用者の id を割り当てる。台帳に無い名前と種類の合わない資格情報は拒まれる。変更は Instance の次の起動から効く。

## Sub-features

- `agent-set` モデル名・git の名前とメールアドレス・2 つの割り当てを変える。
- `agent-reject` 台帳に無い名前と、種類の合わない資格情報を拒む。
- `slack-connect` Slack app の資格情報と利用者の id を割り当てる。
- `live-edit` ホストが動いている間も設定を読み書きできる。

## How to get to it (user POV)

- `bun kurumi agent set <instance> [--model m] [--git-name n] [--git-email e] [--model-credential c] [--github-credential c]`
- `bun kurumi slack connect <instance> --app <credential> --user <Slack の利用者の id>`
- 確かめる側: `bun kurumi instance show <instance>`

## Driving it with bun kurumi

Preconditions:

- `. "$RUN/env"` を読んでいる。台帳に `claude`・`gh`・`slack-a`・`slack-b` がある。

- **設定。** `bun kurumi agent set "$B" --model sonnet --git-name Verify --git-email v@example.com`。exit 0。`instance show "$B"` に `model: sonnet` と `git: Verify <v@example.com>` が出る。
- **割り当て。** `bun kurumi agent set "$B" --model-credential claude --github-credential gh`。exit 0。`instance show "$B"` に `model credential: claude` と `github credential: gh`。
- **拒否。** `bun kurumi agent set "$B" --model-credential gh`（github を model に）、`bun kurumi agent set "$B" --github-credential missing`（台帳に無い）、`bun kurumi slack connect "$B" --app claude --user U1`（model を slack に）は exit 1。`instance show "$B"` は変わらない。
- **Slack の接続。** `bun kurumi slack connect "$B" --app slack-a --user U0OTHER`。exit 0。`instance show "$B"` に `slack: slack-a (user U0OTHER)`。
- **動いている間。** `P=$(sh .claude/skills/verify/scripts/hold.sh "$RUN" "$A")` の後に `bun kurumi agent set "$A" --model haiku` が exit 0 で、`instance show "$A"` に `model: haiku`。`kill -9 $P`。

## Gotchas

- 割り当ては台帳の id で保存される。台帳から資格情報を消しても割り当ては残り、`instance show` は `… (not in the ledger)` と出し、ホストは 14 で止まる。
- `slack connect` を `slack-a` に替えた `$B` は、`$A` と同じ Slack app を使う。ロックの手順（host-startup.md）の前提になるので、別の手順に移る前に `slack-b` に戻す。
