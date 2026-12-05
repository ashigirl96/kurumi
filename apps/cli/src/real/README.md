# 本物での確認（Release の導入と更新）

本物の git・bun・tar・launchd・Docker で、`kurumi update` と `kurumi __install` を隔離した環境で流す。偽の外部コマンドを使う `runCli` の試験では分からない、Release の組み立て、LaunchAgent の起動と入れ替えを確かめる。

`bun run check` では流れない。手で流したときだけ動く。

## 流し方

必要なもの: Docker（起動済み）、`kurumi-op`（保管庫 `Kurumi` の開発の Claude Code のトークンを読む。`setup-kurumi` を見る）。

```sh
bun apps/cli/src/real/release-check.ts            # 全部
bun apps/cli/src/real/release-check.ts --only 3   # 段階 3 だけ（段階 0 の準備は常に流れる）
bun apps/cli/src/real/release-check.ts --from <commit>   # <commit> を先に入れ、段階 2 で今の HEAD へ更新する
```

出力は 1 本の step log で、各コマンドの終了コードと所要時間が出る。段階ごとの結果は最後の summary に並ぶ。トークンは出力に出ない（出力の中身は `***` に置き換える）。

## 確かめること

| 段階 | 内容 |
| --- | --- |
| 0 | `origin/main` を作る。今の `HEAD` を一時の bare repo に `main` として push し、clone する。更新はこの clone から流す |
| 1 | 最初の導入。`update` が Release・`current`・wrapper・空の本番の Kurumi Home（所有者は Release）を作る。wrapper から Connection（model は本物、Slack は偽の Slack）、Slack の利用者の id、Agent、Slack の app の割り当て、`launch-agent install` を行い、Host が `connected` を出す。偽の Slack に DM を送り、本物の 1 ターンの返信が届く |
| 2 | `--from <commit>` のときだけ。段階 1 は <commit> の CLI で導入する。HEAD を push し、入れ済みの古い wrapper から `kurumi update` して HEAD へ更新する。`current` が HEAD に替わり、Host が新しい process で接続し直し、wrapper 越しの補完が出て、もう 1 ターン通る |
| 3 | Host が動いたまま 2 つ目の Release に更新する。Host が新しい process で接続し直し、`current` が替わり、前の Release が残り、もう 1 ターン通る |
| 4 | Host の入口が import で落ちる commit を push して `update` する。起動確認で失敗し、`current`・DB・backup・動いている Host が変わらない |

ターンの待機、`--now`、前面の Host の拒否、自動の巻き戻しは偽の外部コマンドの試験が受け持つので、ここでは流さない。

## 触るもの

- 一時の root（`$TMPDIR/kurumi-release-check-*`）に、`KURUMI_USER_HOME` として全部を置く。plist もここに書き、ここから `launchctl bootstrap` する。`HOME` は変えない。
- LaunchAgent の label は `dev.kurumi.host.<この流しの Kurumi Home の識別子>` なので、本番の Host の label とぶつからない。
- Docker は、この流しの Kurumi Home の id が付いたコンテナ・ネットワーク・中継だけを触る。イメージはコンテキストの hash のタグで 1 度作るだけで、`kurumi-agent:sdk-0.3.332-r2` には触れない。
- 実在の `~/.kurumi`・`~/.local/share/kurumi`・`~/.local/bin/kurumi`・`~/Library/LaunchAgents` には触らない。

## 片付け

どの終わり方でも（失敗・Ctrl-C を含む）最後に次を行い、消したものを出力する。

- この流しの label を `launchctl bootout` する。
- この流しの Kurumi Home の id の Docker の資源を消す。
- 一時の root を消す。Release は書き込み権限が無いので、先に `chmod -R u+w` する。

途中で process ごと落とした場合は、出力の最初の行の root（`kurumi-release-check-*`）の `home.json` の id と、その id の label（`dev.kurumi.host.<id>`）から、手で同じものを探して消す。
