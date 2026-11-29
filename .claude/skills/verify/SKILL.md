---
name: verify
description: Kurumi の CLI（`bun kurumi`）とホスト（`bun apps/host/src/main.ts --instance`）を、一時の KURUMI_HOME で本物のまま動かして振る舞いを証明する。資格情報・Instance・Agent の設定・Slack app のロック・起動の終了コード・LaunchAgent の script を変えたとき、PR を確かめるとき、利用者と同じ使い方で動くかを示すときに使う。
---

# Kurumi を動かして確かめる

Kurumi は macOS で常駐するホストと、それを設定する CLI である。利用者が触るのは次の 2 つ。

- `bun kurumi …`（`apps/host/src/cli.ts`）: 資格情報の台帳、Instance、Agent の設定、Slack の接続。
- `bun apps/host/src/main.ts --instance <name>`: ホスト。起動の順に確かめ、足りないものがあれば終了コードで止まる。

Slack の本物の app と本物のトークンでの 1 往復は、この skill の範囲の外にある（Gotchas を読む）。

用語は `GLOSSARY.md` に従う。機能ごとの手順は `features/README.md` から辿る。

## Launch

常駐するサーバーは無い。依存を入れ、run ごとに一時の置き場所を作る。

```sh
bun install --frozen-lockfile
sh .claude/skills/verify/scripts/sandbox.sh            # 既定は $TMPDIR/kurumi-verify/<時刻>
. "<表示された RUN>/env"                               # KURUMI_HOME・RUN・A・B が入る
```

`sandbox.sh` が作るもの:

- `$RUN/home/credentials.json`: 台帳。`claude`（model）・`gh`（github）・`slack-a`・`slack-b`（slack、同じ team で別の bot）の 4 つ。
- `$RUN/keys.json`: その 4 つの偽の値。id は run ごとの乱数。
- Instance `$A` と `$B`（`v<乱数>-a` と `-b`）。`$A` は Agent の git の設定、2 つの割り当て、`slack-a` の接続を持つ。`$B` は `--from $A` で作り、`slack-b` に繋ぐ。
- `$RUN/evidence/`: 証拠の置き場所。cleanup で消えない。

準備ができた印は、`sandbox.sh` が env を表示して exit 0 で終わること。

ホストを動かす手段は 2 つある。

- **起動の前半だけ**（host.lock → DB → 設定 → 台帳 → Slack app のロック → 鍵束）: `sh .claude/skills/verify/scripts/hold.sh "$RUN" "$A"`。本物の前半の起動を `keys.json` の偽の鍵束で通し、`ready` を出した子プロセスの PID を表示する。通らなければ、その終了コードで終わる。Docker も本物の鍵束も使わない。
- **Slack の手前まで全部**: 本物の鍵束に偽の値を置いてから本物の `main.ts` を起こす。features/host-startup.md の「全部の起動」を読む。

## Doctor

何かおかしいと感じたら、最初にこれを流す。読むだけで、何も変えない。

```sh
sh .claude/skills/verify/scripts/doctor.sh "$RUN"      # RUN を省くと置き場所の確認を飛ばす
```

macOS であること、`package.json` の版の bun、`node_modules`、`bun kurumi` が使い方を返すこと、Docker と `agentImage` のイメージ、`KURUMI_HOME` が本物の `~/.kurumi` でないこと、`$A` と `$B` があることを確かめる。`FAIL` の行が 1 つでもあれば exit 1。Docker とイメージの `FAIL` は、全部の起動の手順だけを止める。

## Drive

- CLI は `bun kurumi <group> <action> …` を、`KURUMI_HOME` を立てた shell で流す。終了コードは 0 が成功、1 が失敗（理由は標準エラー）、2 が使い方の誤り。
- 資格情報の値は標準入力の行で渡す（slack は app-level、bot の順に 2 行）。値を引数で渡す形は無い。
- ホストの終了コードは `apps/host/src/exit-codes.ts` の `exitCodes`。10 は host.lock、11 は Instance が無いか設定が足りない、14 は資格情報を読めない、15 は Slack app を別の Instance が使っている、12・13・16・17 は Docker・イメージ・CA・中継。
- 手順の具体は features/ の各ファイルにある。

## Evidence

- 証拠は `$RUN/evidence/` に置く。`hold.sh` と全部の起動のログはそこに自動で入る。CLI は `bun kurumi … > "$RUN/evidence/<名前>.log" 2>&1; echo "exit $?" >> …` の形で、コマンド・出力・終了コードを残す。
- 利用者の経路で動かす。台帳や DB を手で書き換えて結果を作らない。前提の状態を作るときだけ、`sandbox.sh` か CLI で作る。
- 動作と、その結果の状態の両方を取る。CLI の成功の表示だけでなく、`bun kurumi instance show` や `credential list`、置き場所のファイル（`ls -R "$KURUMI_HOME/instances/$A"`）、`docker ps --filter label=kurumi.relay=$A` で、書かれたものを別の経路から読む。
- 偽物を使ってよいのは、本番でも境界で切れている所だけ。鍵束（`keys.json` の偽物か、本物の鍵束に置いた偽の値）と、Slack に送る偽のトークン。

## Cleanup

```sh
sh .claude/skills/verify/scripts/cleanup.sh "$RUN"
```

`$RUN/pids` に記録した PID（`hold.sh` と、記録した `main.ts`）を止め、`$A` と `$B` の名札の付いたコンテナとネットワークを消し、本物の鍵束に置いた偽の値を消し（`$RUN/keychain-seeded` があるときだけ）、`$RUN/home` を消す。`$RUN/evidence` は残す。プロセスの名前で kill しない。自分で起こした `main.ts` は、起こしたときに `echo $! >> "$RUN/pids"` で記録する。

失敗した試行の後も毎回流す。流した後に `ls "$RUN/evidence"` で証拠が残っていることを確かめる。

## Helpers

すべて repo の root から呼ぶ。

| script | 呼び方 | すること |
| --- | --- | --- |
| `scripts/sandbox.sh` | `sh .claude/skills/verify/scripts/sandbox.sh [<run dir>]` | 一時の置き場所・台帳・偽の値・Instance 2 つを作り、env を表示する |
| `scripts/doctor.sh` | `sh .claude/skills/verify/scripts/doctor.sh [<run dir>]` | 読むだけの確認 |
| `scripts/hold.sh` | `sh .claude/skills/verify/scripts/hold.sh <run dir> <instance> [hang]` | 起動の前半を通した子プロセスを残して PID を表示する。`hang` で鍵束の読み取りを返らなくする（1 秒で打ち切り、14） |
| `scripts/keychain.ts` | `bun .claude/skills/verify/scripts/keychain.ts seed\|delete <run dir>` | `keys.json` の値を本物の鍵束（service `kurumi`）に置く・消す |
| `scripts/cleanup.sh` | `sh .claude/skills/verify/scripts/cleanup.sh <run dir>` | この run が作ったものを消し、証拠を残す |

## Gotchas

- **本番を巻き込まない。** コンテナの名札（`kurumi.agent=<instance>`）と中継の名前（`kurumi-relay-<instance>`）は Docker 全体で共有される。`prod` のような本番と同じ名前の Instance でホストを起こすと、起動時の掃除が本番のターンのコンテナを消す。`sandbox.sh` の `$A`・`$B` だけを使う。
- **本物の `~/.kurumi` に触れない。** `KURUMI_HOME` を立てずに `bun kurumi` を流すと、本番の台帳と Instance を書き換える。`doctor.sh "$RUN"` で確かめてから動かす。
- **本番の Slack app を使わない。** 同じ app に 2 つ目の Socket Mode の接続があると、Slack は本番宛てのメッセージを振り分けて落とす。開発用の app が無いうちは、Slack の 1 往復はこの skill では確かめない。
- **ロックは macOS でだけ効く。** Linux では `O_EXLOCK` が無視され、ホストは起動の最初に 11 で止まる。この skill は macOS 専用。
- **`hold.sh` の子プロセスはロックを持ち続ける。** 同じ Instance で `main.ts` を起こす前に、その PID を kill する。
- `credential add` の slack は、本物の Slack に `auth.test` と `apps.connections.open` を送る。偽のトークンでは通らない。slack の資格情報は `sandbox.sh` が台帳に直接書いて用意している。
