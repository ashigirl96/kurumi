---
name: landing
description: 今の branch の PR に Codex のレビューを頼んで指摘を直し、main に land する。今の branch を land する・merge まで運ぶよう利用者に頼まれたときに使う。
---

# landing

今の branch を 2 段で main に入れる。1 段目が完了するまで、2 段目に手を付けない。

## 1. Codex のレビューで直す（最大 2 周）

作業中の変更を commit して push する。今の branch の PR が無ければ開く（`gh pr list --head "$(git branch --show-current)"`）。

1 周は次の 3 つ:

1. `gh pr comment <PR> --body '@codex review'` でレビューを頼む。何を見るかは、Codex が root の `AGENTS.md` の `## Code Review Rules` から読む。
2. `sh .claude/skills/landing/scripts/wait-codex.sh <PR> <PR の head の SHA>` を background で流し、終わりの知らせを待つ。exit 0 は指摘なし、1 は指摘あり（指摘を `--- comment <id> <path>:<line>` の区切りで出す）、8 は 30 分返らなかった。
3. 指摘ごとに、本物の問題なら直し、直さないなら理由を `gh api 'repos/{owner}/{repo}/pulls/<PR>/comments/<id>/replies' -f body=<理由>` でその指摘に返す。直したものを push する。

- exit 0: 2 段目へ進む。
- 1 周目の直しを push した: 2 周目を始める。
- 2 周目の直しを push した: 3 周目は頼まず、2 段目へ進む。
- exit 8: 止まって利用者に知らせる。この repo で Codex のレビューが有効になっていないことがある。

完了: PR の head が手元の `HEAD` と同じで、最後の周の指摘がどれも「直して push した」か「直さない理由をその指摘に返した」のどちらかになっている。

## 2. Shipping で land する

Skill tool で `dawkinsuke:poteto-mode` を、引数 `shipping` で呼び、その Shipping の手順でこの PR を land する。利用者が landing を頼んだことが、Shipping の求める land の許可になる。

完了: PR が merged で、merge commit が `origin/main` の履歴にある。
