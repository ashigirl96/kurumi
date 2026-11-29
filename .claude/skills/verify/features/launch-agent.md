# LaunchAgent の script

利用者は、Instance の名前を渡して、ログイン時に起動して落ちたら起こし直す LaunchAgent を入れ、外す。label に Instance の名前が入るので、複数の Instance を常駐させても label がぶつからない。

## Sub-features

- `la-install` `dev.kurumi.host.<instance>.plist` を書き、`--instance <instance>` とその Instance のログの path を入れる。
- `la-reject` 規則に合わない名前と、無い Instance を拒む。
- `la-uninstall` 書いた plist を消す。

## How to get to it (user POV)

- `sh apps/host/scripts/install-launch-agent.sh <instance>`
- `sh apps/host/scripts/uninstall-launch-agent.sh <instance>`

## Driving it with the scripts and KURUMI_PLIST_DIR

Preconditions:

- `. "$RUN/env"` を読んでいる。
- `KURUMI_PLIST_DIR` を必ず立てる。立てると plist を書くだけで `launchctl` に登録しない。

- **入れる。** `mkdir -p "$RUN/plist"; KURUMI_PLIST_DIR="$RUN/plist" sh apps/host/scripts/install-launch-agent.sh "$A"; echo $?`。exit 0、`wrote … (not registered)`。`plutil -p "$RUN/plist/dev.kurumi.host.$A.plist"` の `Label` が `dev.kurumi.host.$A`、`ProgramArguments` が bun の絶対 path・`apps/host/src/main.ts`・`--instance`・`$A`、`StandardOutPath` が `$KURUMI_HOME/instances/$A/logs/host.log`、`EnvironmentVariables.KURUMI_HOME` が `$KURUMI_HOME`。`plutil -lint` が通る。
- **拒否。** `KURUMI_PLIST_DIR="$RUN/plist" sh apps/host/scripts/install-launch-agent.sh Bad_Name` は exit 2、`… install-launch-agent.sh "${A%-a}-none"` は exit 1。どちらも plist を増やさない。
- **外す。** `KURUMI_PLIST_DIR="$RUN/plist" sh apps/host/scripts/uninstall-launch-agent.sh "$A"; ls "$RUN/plist"`。plist が消える。

## Gotchas

- `KURUMI_PLIST_DIR` を立て忘れると、本物の `~/Library/LaunchAgents` に書き、`launchctl bootstrap` でホストを常駐させる。
- 改行を含む名前を script が通す（#32）。
