# エージェントのイメージ

Turn ごとのコンテナで動かす Claude Code CLI のイメージ。SDK `0.3.332` を入れると付いてくる linux 向けの `claude`（CLI 2.1.332）を PATH に置く。
アーキテクチャは固定しない。`docker build` を動かした先（`linux/arm64` か `linux/amd64`）の `claude` が入る。
専用の利用者は作らない。`docker run --user <uid:gid>` で走らせる。

```sh
bun run kurumi image prepare
```

## 入っているもの

- `claude`、`git`、`gh`、`curl`、`ca-certificates`、`python3`、`pip`、`build-essential`、`nodejs`、`npm`、`bun`（土台のイメージ）。ブラウザは入れない。
- 記憶のプラグイン `/opt/kurumi/memory-plugin`（name は `kurumi-memory`）。`SessionStart` の `startup` と `compact` でだけ、記憶の案内と目次 `/work/memory/MEMORY.md` を 8000 バイトを上限として出す。`PreCompact` では、標準出力の「決定事項」「未決の事項」の節を要約に残す指示が、手動と自動の圧縮の両方で要約の指示になる。フックは exit 2 を返さず（自動の圧縮が毎ターン止まる）、`timeout` は 5 秒である。中身は `opt/kurumi/memory-plugin/` のファイルで、`Dockerfile` が `COPY` する。
- OS の道具はここに足す。実行時の `apt-get` はしない（ルートは読み取り専用で、利用者は root ではない）。
- 言語のパッケージは HOME（`/home/kurumi`、Agent の `home`）の下に入る。`NPM_CONFIG_PREFIX`、`PIP_USER`、`PIP_BREAK_SYSTEM_PACKAGES`、`BUN_INSTALL`、`BUN_INSTALL_BIN` がそこを向き、PATH に HOME の下の `bin` が入っている。土台のイメージは `BUN_INSTALL_BIN` を `/usr/local/bin` に向けているので、上書きしないと `bun add -g` が読み取り専用で落ちる。
- 外への通信、CA の束、git の名前は、イメージではなく `docker run` の環境変数と mount で渡る（`src/sandbox/agent-sandbox.ts`）。

## 版を上げる

SDK の版を上げるときは、root の `package.json` の catalog と `Dockerfile` の版を変え、`bun run check` を流す。`scripts/check-image-sdk.sh` が、2 つの版のずれを指す。
タグは build のコンテキスト（`.dockerignore` が外すもの以外の、このディレクトリの全ファイル）の中身の hash から決まる（`src/sandbox/agent-sandbox.ts` の `agentImageTag`）。ファイルを変えるとタグが変わるので、手でタグを上げない。ホストは起動前に、このタグのイメージがあるかを確かめる。

ホストは Docker Desktop for Mac だけを対象にする。確認は arm64 だけで行った。本物での確認の流し方は `src/real/README.md`、隔離の確認の手順と結果は `src/real/isolation-check.md`。
