# 本物での確認（Release の導入と更新）

本物の git・bun・tar・launchd・Docker で、`kurumi update` と `kurumi __install` を隔離した環境で流す。偽の外部コマンドを使う `runCli` の試験では分からない、Release の組み立て、写した `bun` での鍵束の読み取り、LaunchAgent の起動と入れ替えを確かめる。

`bun run check` では流れない。手で流したときだけ動く。

## 流し方

必要なもの: Docker（起動済み）、`agent-op`（Claude Code のトークンを読む）、鍵束を読める macOS のログイン session。

```sh
bun apps/host/src/real/release-check.ts            # 全部
bun apps/host/src/real/release-check.ts --only 2   # 段階 2 だけ（段階 0 の準備は常に流れる）
```

出力は 1 本の step log で、各コマンドの終了コードと所要時間が出る。段階ごとの結果は最後の summary に並ぶ。トークンは出力に出ない（出力の中身は `***` に置き換える）。

## 確かめること

| 段階 | 内容 |
| --- | --- |
| 0 | `origin/main` を作る。今の `HEAD` を一時の bare repo に `main` として push し、clone する。更新はこの clone から流す |
| 1 | 最初の導入。`update` が Release・`current`・wrapper・空の本番の Kurumi Home（所有者は Release）を作る。wrapper から資格情報（model は本物、GitHub は偽、Slack は偽の Slack）、Instance、agent、Slack の接続、`launch-agent install` を行い、Host が `connected` を出す。偽の Slack に DM を送り、本物の 1 ターンの返信が届く。写した `bun` が鍵束を確認なしで読む |
| 2 | 暫定の本番の形（d3bfe9c のコードで作った、所有者の記録も台帳の版も無い Kurumi Home）に `update --adopt` を 2 回流し、2 回目が同じ状態になる（記録の id、台帳の版、イメージの記録、DB の照合）。旧い名札の Docker の資源が消える |
| 3 | Host が動いたまま 2 つ目の Release に更新する。Host が新しい process で接続し直し、`current` が替わり、前の Release が残り、新しい `bun` も前の `bun` が書いた鍵束の項目を読み、もう 1 ターン通る |
| 4 | Host の入口が import で落ちる commit を push して `update` する。起動確認で失敗し、`current`・DB・backup・動いている Host が変わらない |

ターンの待機、`--now`、前面の Host の拒否、自動の巻き戻しは偽の外部コマンドの試験が受け持つので、ここでは流さない。

## 触るもの

- 一時の root（`$TMPDIR/kurumi-release-check-*`）に、`KURUMI_USER_HOME` として全部を置く。plist もここに書き、ここから `launchctl bootstrap` する。`HOME` は変えない（変えると `Bun.secrets` が空を返す）。
- Instance の名前は流すたびに `kcheck-<6 桁の 16 進>`。label は `dev.kurumi.host.kcheck-...`。
- 鍵束は service `kurumi` に、この CLI が作る乱数の id の項目だけを作る。
- Docker は、この流しの Kurumi Home の id が付いたコンテナ・ネットワーク・中継だけを触る。段階 2 では旧い名札を試すために、`kcheck-` 付きの名前のネットワークとコンテナを作る。イメージは Dockerfile の hash のタグで 1 度作るだけで、`kurumi-agent:sdk-0.3.332-r2` には触れない。
- 実在の `~/.kurumi`・`~/.local/share/kurumi`・`~/.local/bin/kurumi`・`~/Library/LaunchAgents` には触らない。

## 片付け

どの終わり方でも（失敗・Ctrl-C を含む）最後に次を行い、消したものを出力する。

- この流しの label を `launchctl bootout` する。
- この流しの Kurumi Home の id の Docker の資源と、段階 2 で作った旧い名札の資源を消す。
- 鍵束の項目を `credential remove` で消し、残りは台帳（backup の写しを含む）の id から直接消す。
- 一時の root を消す。Release は書き込み権限が無いので、先に `chmod -R u+w` する。

途中で process ごと落とした場合は、出力の最初の行の root（`kurumi-release-check-*`）の `home.json` の id と `kcheck-` の label から、手で同じものを探して消す。
