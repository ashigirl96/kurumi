---
name: upgrade-dependencies
description: repo 全体の外部依存を最新の安定版へ上げ、見つけた候補ごとの判定と検証を台帳にして PR に載せる。
disable-model-invocation: true
---

# upgrade-dependencies

repo が外から取り込む物（パッケージ、ランタイム、イメージ、イメージの中で入れる物、CI の action と runner）を全部見つけ、最新の安定版へ上げる。作業の芯は **台帳**: 見つけた候補 1 つに 1 行を作り、空欄の無い台帳を PR の本文に載せて終わる。PR から先は CLAUDE.md の開発の流れに従い、常駐の Host（launchd）への反映はしない。

## 台帳

scratchpad の `ledger.md` に、候補ごとに次の欄の表を作る。

| 欄 | 中身 |
| --- | --- |
| 候補 | 名前と置き場所（`file:line`）。置き場所が複数なら全部 |
| 指定 | ファイルに書かれた版（固定・範囲・動くタグ・無指定） |
| 解決 | 今実際に入る版 |
| 最新 | 公式の出所が出す最新の安定版。プレリリースを意図して使っているなら、その系列の最新も |
| 組 | 一緒に動かす候補 |
| 判定 | 更新・見送り・対象外 |
| 理由 | 読んだ出所の URL と要点（破壊的な変更、移行、見送り・対象外の訳） |
| 検証 | 流したコマンド、そのときの commit の SHA、結果 |

入れる物の無い欄は `—` にする。対象外の行は 候補 と 理由 だけでよく、同じファイルの対象外はまとめて 1 行にする。

## 1. 見つける

追跡されたファイルから、外の物を取り込む箇所を全部挙げる。版の書き方ではなく、取り込む動作で探す。無指定の物（`apt-get install` の名前だけ、`latest` の runner、major だけのタグ）は版の文字列を持たないので、版で探すと落ちる。

```sh
git ls-files -z -- . ':!bun.lock' ':!.claude/skills/upgrade-dependencies' | xargs -0 grep -nIE '^\s*FROM |uses:|runs-on:|-version|packageManager|"(dependencies|devDependencies|peerDependencies|optionalDependencies|catalog)"|apt-get install|apk add|(bun|npm|pnpm|pip|uv|go|cargo|gem) (install|add)|npx |bunx |curl |wget |docker (build|run|pull)|@sha256:'
```

当たりを台帳の行にし、外の物を取り込んでいない当たり（文書の中の説明など）は対象外と書く。npm の宣言は `bun outdated --recursive` でも照らし合わせる。これが見るのは `package.json` と catalog だけで、Dockerfile の RUN の中で書く `package.json` などは見ない。

**解決** は書かれた版から推さず、入る物から読む:

- npm: `bun.lock`。範囲指定は、書かれた下限より新しい版に解決していることがある。
- イメージ: 同じタグでも中身は作り直される。`docker buildx imagetools inspect <image> --format '{{json .Image}}'` で今の digest と `created` を読む。
- イメージの中で入れる物: `agentImageTag()` はコンテキストの hash なので、Dockerfile を変えない限り前に作ったイメージが使い回され、今日の apt やレジストリの解決は見えない。`docker build --pull --no-cache --progress=plain -t <使い捨てのタグ> <コンテキスト>` で作り、ビルドの出力の `--version` と、それが出ない物は `docker run --rm` の中の `dpkg-query -W` で読む。apt の物の 最新 は、ベースイメージの Debian の系列で入る版とする。使い捨てのタグは台帳を書き終えたら消す。
- CI: major のタグが今指す release と、CI の run のログの runner のイメージの版。

完了: 掃き出しの当たりが全部、台帳の行か対象外の行に含まれ、対象外でない行の 指定・解決・最新 が埋まっている。

## 2. 調べる

解決と最新が違う行ごとに:

- 解決から最新までの release を全部読む（最新だけでなく間の版も）。出所は、そのパッケージの公式の release・変更履歴・移行の案内・互換の表（npm の `npm view <pkg> dist-tags time`、`gh release list -R <owner/repo>`、イメージのレジストリ、ディストリビューションのパッケージの頁）。破壊的な変更、非推奨、求めるランタイムや peer の版を拾う。
- 今の版を選んだ訳を `git log -S'<今の版>' -- <file>` の commit の本文で読む。訳（プレリリースを意図して使う、既知の不具合を避ける）が今も成り立つなら守り、成り立たなくなったら、そのことを理由に書いて外す。
- 組を決める: peerDependencies、同じ版で一緒に出る一族、ランタイムとその型、repo の check が揃えを強いるもの（`scripts/` と CLAUDE.md の表）、同じ物を複数のファイルが別々に書いている箇所。
- 安全: 更新の前後で `bun audit` を流す。新しい版の公開元（npm の publisher、repo）が今の版と同じこと、非推奨になったパッケージなら後継を確かめる。

完了: 全行に判定があり、更新と見送りの行の理由が、読んだ出所の URL を挙げている。

## 3. 上げる

組ごとに 1 commit にする。組の全部の置き場所を同じ commit で動かす。

- npm の宣言は `bun update --latest <組の名前…>` で上げ、`git diff package.json` で組の全部が動いたことを見る。動かなかった物（名前を指した catalog の物が `no changes` で残ることがある）は、版を書き換えて `bun install` を流す。`bun install --frozen-lockfile` が通る状態で commit する。
- 宣言に出ない推移的な依存は、組を上げ終えた後に `bun update`（`--latest` なし）で範囲の中の最新へ寄せて 1 commit にし、台帳に 1 行足す。
- 版を書いていない物（apt の名前だけ、動くタグ）は書き換える版が無く、イメージのタグもコンテキストが変わらない限り作り直されない。今日の解決を取り込むためにコンテキストを変えるか、解決を記録して見送るかを判定し、理由を書く。
- 移行の案内に従って新しい API へ移す。`tsc` と `oxlint` が出す非推奨と、2 で拾った破壊的な変更が手がかり。`effect` を上げたら、install の後に新しい版の `node_modules/effect/AGENTS.md` を読み直してから移す。
- 回避策を消す: その依存の名前が出るコメントと、依存の不具合や制約を理由にしたコードを `grep` で探す。新しい版で理由が消えたなら回避策ごと消し、回避策が防いでいた失敗が新しい版で起きないことを流して確かめる。
- 組が 4 の検証を通らず直せないなら、その組の commit を戻し、判定を見送りにして、理由に失敗の出力を書く。

完了: 判定が更新の行ごとに commit があり、上げた後に読み直した解決が最新と一致する。

## 4. 確かめる

変えた物が届く範囲に合わせて流す。何を流すかは CLAUDE.md の表に従い、ここではそれに足すものだけを書く。

- イメージかその中身を変えたら: 新しいタグのイメージを 1 の方法で作り、入った版が台帳の 解決 と合うことを見てから、CLAUDE.md の表の Docker と本物の試験を流す。
- Bun を上げたら: 手元の `bun` も `bun upgrade` で上げ、`bun --version` が `packageManager` と一致してから、CLAUDE.md の表の手元の試験を流す。常駐の Host は手元の `bun` を絶対パスで動かすので、次に再起動した時から新しい版で動く。このことを報告に書く。Bun の組を見送りに戻したら、手元の `bun` も `curl -fsSL https://bun.com/install | bash -s bun-v<前の版>` で戻す。
- CI を変えたら: 手元では流れないので、PR の CI の run で確かめる。PR で流れないジョブ（`if:` で push に絞ったもの）に効く変更は、merge の後の main の run で確かめると台帳に書き、利用者に渡す。
- 振る舞い: 実行時に読み込まれる物（Host・Web・CLI の依存、イメージの中身、ランタイム）を変えたら、振る舞いが変わるものとして CLAUDE.md の「振る舞いの変更と手動確認」に従う。開発の道具（lint・型・書式・試験の道具）だけなら手動確認なしで進む。

完了: 更新・見送りの行の 検証 が埋まり、書かれた SHA が PR の head と同じ（merge の後に確かめる物を除く）。

## 5. 渡す

PR を開き、本文に台帳を載せる。

完了: 台帳に空欄が無く（`—` は可）、更新の行は commit に、見送りの行は理由に対応している。
