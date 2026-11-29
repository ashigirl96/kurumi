# エージェントのイメージ

Turn ごとのコンテナで動かす Claude Code CLI のイメージ。SDK `0.3.332` を入れると付いてくる linux 向けの `claude`（CLI 2.1.332）を PATH に置く。
アーキテクチャは固定しない。`docker build` を動かした先（`linux/arm64` か `linux/amd64`）の `claude` が入る。
専用の利用者は作らない。`docker run --user <uid:gid>` で走らせる。

```sh
docker build -t kurumi-agent:sdk-0.3.332-r2 packages/agent-runtime/container
```

## 入っているもの

- `claude`、`git`、`gh`、`curl`、`ca-certificates`、`python3`、`pip`、`build-essential`、`nodejs`、`npm`、`bun`（土台のイメージ）。ブラウザは入れない。
- OS の道具はここに足す。実行時の `apt-get` はしない（ルートは読み取り専用で、利用者は root ではない）。
- 言語のパッケージは HOME（`/home/kurumi`、Workspace の `home`）の下に入る。`NPM_CONFIG_PREFIX`、`PIP_USER`、`PIP_BREAK_SYSTEM_PACKAGES`、`BUN_INSTALL`、`BUN_INSTALL_BIN` がそこを向き、PATH に HOME の下の `bin` が入っている。土台のイメージは `BUN_INSTALL_BIN` を `/usr/local/bin` に向けているので、上書きしないと `bun add -g` が読み取り専用で落ちる。
- 外への通信、CA の束、git の名前は、イメージではなく `docker run` の環境変数と mount で渡る（`src/sandbox.ts`）。

## 版を上げる

SDK の版を上げるときは、root の `package.json` の catalog と `src/sandbox.ts` の `agentImage` を変え、`bun run check` を流す。`scripts/check-image-tag.sh` が、`Dockerfile` の版と、文書と試験に残る古いタグを指す。
イメージの中身だけを変えるときは、タグの末尾の `-r<番号>` を上げる。ホストは起動前に、このタグのイメージがあるかを確かめる。

ホストは Docker Desktop for Mac だけを対象にする（ADR-0011）。確認は arm64 だけで行った。本物での確認の流し方は `src/real/README.md`、隔離の確認の手順と結果は `docs/isolation-check.md`。
