---
name: dev
description: 利用者が手で機能を確かめる dev 環境（Host と Web）を今の checkout から起こし、確認が済んだら止めて消す。dev を起こす・手動確認の環境を用意する・確認が済んで片付けるときに使う。
---

# dev

今の checkout のコードで Host と Web を起こし、利用者の手動確認に渡す。Kurumi Home は checkout の `.kurumi`、port は空いているものを使うので、常駐の Host（launchd）やほかの checkout の dev と混ざらない。起こすのも止めるのも、この skill の 2 つの script だけで行う。dev の Host も本番と同じ `~/.config/kurumi/denied-hosts` を読むので、そのファイルが無い間は Run を断る（空のファイルでよい）。

## 起こす

1. `sh .claude/skills/dev/scripts/up.sh` を流す。完了: 最後に `Host:`・`Web:`・`CLI:` の 3 行が出る。
   - 失敗したら、出たログの末尾を読んで直す。`.kurumi` が up.sh の作ったものでないと断られたら、その中身を利用者に見せて扱いを聞く。
   - Web は `bun --hot` で動き、Web のコードの変更はタブを読み直せば映る。Host のコードを変えたら、片付けてから起こし直す。
2. 確認に要る Connection を入れる。値は手元の指示（`CLAUDE.local.md`）にある読み方で読み、標準入力で渡す。CLI は `CLI:` の行の前置きを付けて流す（例: `. .kurumi/dev/env && bun run kurumi connection add anthropic`）。完了: `connection list` に要るものが並ぶ。
3. `open .kurumi/web.webloc` で、利用者のブラウザに入場の URL を開く。入場の URL にはトークンが入るので、ファイルの中身を会話にも出力にも出さない。
4. 利用者に渡して止まる。渡すもの: Web の URL、CLI の前置き、確認すべき変更点と期待する結果、それを試す Run のコマンド。

## 片付ける

利用者が確認を済ませたと言ったら（問題ない・OK・片付けて）:

1. `sh .claude/skills/dev/scripts/down.sh` を流す。Host と Web を PID で止め、Run のコンテナとネットワークが残っていないことを確かめてから、`.kurumi` を消す。完了: `removed <path>` が出る。
   - 失敗したら `.kurumi` は残る。出た理由を利用者に伝え、残ったプロセスやコンテナは、出た PID か label を名指して扱う。
2. 確認のために自分が開いたブラウザのタブと一時のファイルを片付ける。
3. 報告に、消したものと戻し方を 1 行ずつ書く。Connection の値の正本は手元の指示の置き場にあるので、`.kurumi` を消しても up.sh と手順 2 で戻せる。

## 持ち主のいない跡を掃除する

worktree ごと消えた checkout の Host・Web、テストが残したプロセス、Kurumi Home の無いコンテナ・ネットワーク、どの checkout も使わない `kurumi-agent` のイメージは、`sh .claude/skills/dev/scripts/sweep.sh` で挙げる。挙がったものを利用者に見せ、承認を得てから `--yes` を付けて消す。launchd の Host・Web と、今ある checkout の up.sh が起こした dev は残る。
