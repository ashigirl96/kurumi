# Kurumi の確認の地図

Kurumi の利用者から見える振る舞いを確かめる手順の、保守される置き場所。動かす前にこの索引を読み、合う機能のファイルを手順として使う。

## Baseline preconditions

- macOS で、repo の root にいる。`bun install --frozen-lockfile` が済んでいる。
- `sh .claude/skills/verify/scripts/sandbox.sh` で run を作り、`. "$RUN/env"` を読んでいる。
- `sh .claude/skills/verify/scripts/doctor.sh "$RUN"` に `FAIL` が無い（Docker の `FAIL` は全部の起動の手順だけを止める）。
- この run が作っていない Instance と、本物の `~/.kurumi` を動かさない。

## Driving conventions

- どの手順も、`sandbox.sh` が作った状態から始める。前提が違う手順は、その前提を CLI で作る。
- コマンドは書いてあるとおりに流す。名前と flag を変えない。
- 状態を変えた後は、別の command か置き場所のファイルで読み直す。

## Proof and skip reporting

- CLI の証拠は、コマンド・標準出力・標準エラー・終了コードを `$RUN/evidence/` に残す。
- 状態の証拠は、書いた経路とは別の読み方（`instance show`、`credential list`、`ls`、`docker ps`）で取る。
- 証拠には、機能の ID と使った入口を書く。
- 前提が揃わず流せなかった入口は、試したコマンドと欠けた前提を書いて報告する。別の入口で通ったことを、その入口が通ったとは書かない。

## Feature entry contract

各ファイルは H1 の題と、利用者から見た振る舞いの段落で始まり、`Sub-features`、`How to get to it (user POV)`、`Driving it with <harness>`、`Gotchas` の 4 つの H2 をこの順で持つ。実装の中身は書かず、利用者の経路・固い目印・要る状態・コマンド・見える証拠だけを書く。

## Features

- [資格情報](./credentials.md): 登録・一覧・作り直し・削除と、値の確認、値の無い項目の表示。
- [Instance](./instances.md): 作成・`--from`・一覧・表示・削除と、動いている Instance の削除の拒否。
- [Agent の設定と Slack の接続](./agent-and-slack.md): `agent set` と `slack connect`、種類の合わない割り当ての拒否。
- [ホストの起動](./host-startup.md): 終了コード 10・11・14・15、Instance を並べること、Slack の手前までの全部の起動。
- [Slack app の作成の画面](./slack-create-app.md): manifest を埋めた URL。
- [LaunchAgent の script](./launch-agent.md): Instance の名前を入れた plist。
