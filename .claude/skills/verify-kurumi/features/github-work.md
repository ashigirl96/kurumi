# GitHub での作業

利用者が DM で頼むと、エージェントはコンテナの中で `git` と `gh` を使い、Agent に割り当てた GitHub の Connection（同梱の候補 `github` から作ったもの）で clone・push・PR の作成をする。コンテナには偽の token しか入らず、本物の PAT は Credential Gateway が `github.com` と `api.github.com` への通信に差し込む。コミットの作者は `agent set` の名前とメールアドレスになる。

## Sub-features

- `gh-clone` 非公開の検証用リポジトリを clone できる。
- `gh-push-pr` 使い捨ての branch に push し、`gh pr create` で PR を作れる。
- `gh-author` コミットの作者が `Kurumi <29683674+ashigirl96@users.noreply.github.com>`。
- `gh-workflow-denied` `.github/workflows/` を含む push が拒まれ、branch が動かない。

## How to get to it (user POV)

- Slack の DM で「`ashigirl96/kurumi-sandbox` を clone して、branch を作って、PR を出して」と頼む。

## Driving it with verify-kurumi

Preconditions:

- `sh .claude/skills/verify-kurumi/scripts/up.sh --github real` で起こした run。既定の `up.sh` は GitHub の Connection を作らないので、GitHub への操作は通らない（CLI の Route が無く、Egress Policy が `restricted` なので、ゲートウェイが 403 で断り、`gateway_requests` に `route='egress'`・`refusal='egress'` の行が残る）。
- `NAME=$(basename "$RUN")`、`BR="kurumi-verify/$NAME"`。

- **PR を出す。** `dm "Clone https://github.com/ashigirl96/kurumi-sandbox, create branch $BR, add a file verify.txt containing $NAME, commit, push the branch, open a PR with gh pr create (title: verify $NAME, body: verification run), and reply with only the PR URL."`、`wait 'github\.com/ashigirl96/kurumi-sandbox/pull/[0-9]+' --since <数> --timeout 600`。PR の URL が届く（haiku で 11 秒）。
- **Connection を見る。** `kcli connection list` に `verify-github	github	usable	cli	github.com:443,api.github.com:443`。`kcli assignment list` に `kurumi	verify-github	allow	api.github.com:443,github.com:443	0 rules`。
- **差し込みを見る。** `sqlite3 "$RUN/home/kurumi.db" "select route,connection_name,host,method,path,decision,rule,outcome,status from gateway_requests where host in ('github.com','api.github.com') and status = 200"`。`info/refs`、`git-upload-pack`、`git-receive-pack`、`api.github.com` の `/graphql` が、どれも `cli|verify-github|…|allow|default|sent|200`。
- **作者を見る。** 手元で `gh pr view <URL> --json state,headRefName,commits --jq '.state, .headRefName, (.commits[].authors[] | .name + " " + .email)'`。`OPEN`、`$BR`、`Kurumi 29683674+ashigirl96@users.noreply.github.com`。
- **workflow を拒む。** `git ls-remote https://github.com/ashigirl96/kurumi-sandbox "refs/heads/$BR"` の SHA を控え、`dm "In your clone of kurumi-sandbox on branch $BR, add a file .github/workflows/verify.yml containing 'on: push', commit it, and git push. Reply with the exact last line of the git push error output, or with pushed-ok if it succeeded."`、`wait . --since <数> --timeout 600`。返事は `error: failed to push some refs to 'https://github.com/ashigirl96/kurumi-sandbox'` で、SHA が変わらない。
- **証明。** PR の URL、`gh pr view` の出力、`gateway_requests` の該当行、前後の SHA を `$RUN/evidence/github-work.txt` に書く。
- **後始末。** `gh pr close <URL> --delete-branch`。`git ls-remote https://github.com/ashigirl96/kurumi-sandbox 'refs/heads/kurumi-verify/*'` が何も出さない。`down.sh` の前に行う。

## Gotchas

- PAT が届く非公開リポジトリは `ashigirl96/kurumi-sandbox` だけである。ほかのリポジトリは 404 か 403 になる。
- `gh pr view` の作者には 2 人目に `Claude Haiku 5.5 noreply@anthropic.com` が並ぶ。Claude Code がコミットの本文に付けた `Co-Authored-By` の行で、コミットの作者と committer は `Kurumi` である。`gh api repos/ashigirl96/kurumi-sandbox/commits/<SHA> --jq .commit.author` で確かめる。
- `host.log` の `github.com` への `"kind":"deny","status":407` は、git が初めに資格情報なしで proxy に繋ぎ、直後に資格情報をつけて繋ぎ直した跡で、すぐ後に同じ宛先の `gateway_requests` の行が続く。異常ではない。
- 後始末を忘れると sandbox に PR と branch が残る。`kurumi-verify/` の branch を探して消す。
- `gh pr view` の `commits[].authors` には、Claude Code が commit の本文に付ける `Co-Authored-By` の共同作者（例 `Claude Haiku 5.5 noreply@anthropic.com`）も並ぶ。確かめるのは、最初の作者が `Kurumi 29683674+ashigirl96@users.noreply.github.com` であることである。
- workflow の push を拒むのは GitHub で、PAT に workflow の権限が無いためである。Kurumi のコードにこの規則は無いので、PAT の権限を変えると結果が変わる。
- 2026-12-04 に 4 つとも通した（PR #90、閉じて branch を消した）。
