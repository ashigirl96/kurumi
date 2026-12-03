---
name: land-prs
description: 溜まっている pull request を 1 件ずつ main に merge する。PR ごとに、最新の main への rebase、独立の検証、CI、merge の 1 周を終えてから次へ進み、開いている PR が無くなるまで続ける。PR をまとめて merge する・溜まった PR を片付けるときに使う。
---

# land-prs

開いている PR を、1 件ずつ **1 周** で main に入れる。1 周は「rebase → 検証 → CI → merge」の 4 段で、今の PR の 1 周が終わるまで、ほかの PR の rebase・検証・CI には手を付けない。判定は「その main の上のその head」にだけ効くので、先回りした判定は main が進んだ時点で捨てることになる。

script は `scripts/` にあり、repo の root から `sh .claude/skills/land-prs/scripts/<名前>.sh` で流す。

## 始める前

1. `gh pr list --state open` で PR を一覧し、順番を決める。並べ方:
   - 試験の不安定さを直す PR を先にする。後の PR の CI が安定する。
   - 同じファイルを触る PR は、小さい方を先にする。後の方の衝突が小さくなる。
   - 残りは番号順。
2. 決めた順と理由を、作業の記録（scratchpad の `decisions.tsv`、1 行 1 決定）に書く。以降も、merge・検証の判定・方針の変更を 1 行ずつ足す。

完了: 全 PR の順番と、その理由が記録にある。

## 1 周

### 1. rebase

`sh .claude/skills/land-prs/scripts/rebase.sh <PR> <branch>`

保留中の自動 merge を外し、remote の SHA を lease にして、最新の main へ rebase した head を force-push する。最後の行に新しい head と、rebase の前後で差分の patch-id が同じかを出す。

- **patch-id が同じ**: そのまま 2 へ。
- **patch-id が違う**: `diff <(git diff <古い base> <古い head>) <(git diff <main> <新しい head>)` で差分どうしを比べる。文脈行と行番号のずれだけなら 2 へ。足す・消す行が変わっていたら、何が変わったかを記録に書いてから 2 へ。
- **衝突（exit 2）**: script が残した worktree で、衝突した塊ごとに解く。`git checkout --ours`・`--theirs` はファイル全体を片側の版にし、もう片側の衝突していない変更まで消す（rebase の途中では `--ours` が main、`--theirs` が PR の側）。main 側に同じ直しが既に入っているなら、その塊は main 側を採る。解いたら `git rebase --continue`、その worktree で `bun install --frozen-lockfile` と `bun run check:static` を通し、script が出した `git push --force-with-lease=… origin HEAD:refs/heads/<branch>` で push する。PR の本文の Evidence が、捨てた側の版を指していないか読み直し、違っていれば本文に書き足す。

完了: PR の head が main の先端の上にあり（`git merge-base --is-ancestor`）、その head を記録した。

### 2. 検証

この head で、検証役の subagent を **1 つだけ** 起こす。依頼文は [`verifier-brief.md`](verifier-brief.md) を読ませ、PR 番号・head の SHA・base の SHA と、その PR で利用者の道筋に当たる確かめ方（`verify-kurumi` で Host を動かす、本物の CLI を base と head に流す、など）を添える。検証役は PR に判定（`PASS`・`PASS+NOTES`・`FAIL`）をコメントで残す。

- 判定を書いたのが、その PR を書いていない agent であること。CI の緑とレビューの bot は判定に数えない。
- `FAIL` なら merge しない。理由を PR の持ち主に返し、次の PR に進む。
- main がこの判定の後に動いたら、判定を捨てて 1 からやり直す。patch-id が同じでも持ち越さない。
- `NOTES` にある main 側の不具合は、開いている PR に含まれていなければ issue にする（`needs-triage`）。

完了: 今の head の SHA と今の main の SHA を名指した判定が、PR のコメントにある。

### 3. CI

`gh pr checks <PR> --watch --interval 60` で、今の head の CI が終わるのを待つ。2 の検証と並べて待ってよい（同じ PR の中のこと）。

- PR の CI は Linux だけで、`macos` のジョブは `skipping` になる。macOS のジョブは main への push でだけ流れる。PR が macOS で通ることは、検証役が手元の Mac で流す `bun run check` で確かめる。
- ジョブが runner の付かないまま `cancelled` で終わった、ログの無い失敗は基盤の側の失敗とみなし、`gh run rerun <run> --failed` で 1 回だけ流し直す。2 回目も同じなら、そこで止めて報告する。
- 試験の失敗は PR の持ち主に返す。

完了: 今の head で、`macos` 以外のチェックが全部 `pass`。

### 4. merge

`sh .claude/skills/land-prs/scripts/land.sh <PR> <検証した head の SHA>`

直前に `git fetch` して、main が検証のときの SHA のままかを確かめてから流す。script は、チェックを読み直し、PR の head が検証した SHA のままかを確かめ、`--match-head-commit` で検証した head だけを squash merge し、main に入ったこと・手元の main を `pull --ff-only` で揃えたこと・merge commit の中身が検証した head と同じことを出す。main の CI は待たず、取り消しもしない。続けて merge すると、CI の設定（`cancel-in-progress`）が main の前の run を止め、最後の merge の run が全部の PR をまとめて macOS で確かめる。

merge の後、検証役の worktree と branch（`.claude/worktrees/agent-*`、`worktree-agent-*`）を消す。鍵が掛かっていても、検証役が終わっていれば `git worktree remove -f -f` で消せる。

完了: script が `in main`・`local main == origin/main`・`content == verified head` の 3 行を出した。

### 5. 次へ

`gh pr list --state open` で一覧し直す。途中でほかの session が出した PR も、同じ 1 周に入れる。開いている PR が無くなったら終わる。

## 止まるとき

人の判断が要るときだけ止まる: 検証役の `FAIL`、2 回続く基盤の失敗、PR の持ち主が手を入れている最中に見える PR（branch が rebase の直後にまた動いた、など）。

ほかの session の PR を rebase すると、その session の手元の branch は remote と食い違う。最後の報告で、どの branch が書き換わったかを伝える。

## 報告

PR ごとに、判定と判定を出した検証役、merge commit の SHA を 1 行で並べる。途中で変えた方針、立てた issue、片付けたもの、確かめていないことを書く。
