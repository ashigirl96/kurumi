# エージェントのイメージ

Turn ごとのコンテナで動かす Claude Code CLI のイメージ。SDK `0.3.332` を入れると付いてくる linux 向けの `claude`（CLI 2.1.332）を PATH に置く。
アーキテクチャは固定しない。`docker build` を動かした先（`linux/arm64` か `linux/amd64`）の `claude` が入る。
専用の利用者は作らない。`docker run --user <uid:gid>` で走らせる。

```sh
docker build -t kurumi-agent:sdk-0.3.332 packages/agent-runtime/container
```

SDK の版を上げるときは、`Dockerfile` の版、タグ、root の `package.json` の catalog を一緒に変える。

ホストは Docker Desktop for Mac だけを対象にする（ADR-0011）。確認は arm64 だけで行った。本物での確認の流し方は `src/real/README.md`、隔離の確認の手順と結果は `docs/isolation-check.md`。
