---
name: landing
description: 今の branch を PR にしてレビューの指摘を直し、main に land する。今の branch を land する・merge まで運ぶよう利用者に頼まれたときに使う。
---

# landing

今の branch を 2 段で main に入れる。1 段目が完了するまで、2 段目に手を付けない。

## 1. レビューで直す

1. 作業中の変更を commit して push する。今の branch の PR が無ければ開く（`gh pr list --head "$(git branch --show-current)"`）。
2. Skill tool で `code-review` を、引数 `medium <PR 番号>` で呼ぶ。
3. 指摘のうち本物の問題を直して push する。直したら 2 に戻り、新しい指摘が出なくなるまで繰り返す。

完了: PR の head が手元の `HEAD` と同じで、その head に対する最後のレビューの指摘がどれも「直して push した」か「直さない理由を PR に書いた」のどちらかになっている。

## 2. Shipping で land する

Skill tool で `dawkinsuke:poteto-mode` を、引数 `shipping` で呼び、その Shipping の手順でこの PR を land する。利用者が landing を頼んだことが、Shipping の求める land の許可になる。

完了: PR が merged で、merge commit が `origin/main` の履歴にある。
