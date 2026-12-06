# Kurumi の Host

`kurumi` は、1 つのプロンプトを隔離したコンテナの中の Claude Code で最後まで動かす CLI である。会話の続きは持たない。

## 使い方

前提は Docker Desktop for Mac と Bun。Kurumi Home の既定は `~/.kurumi-v2` で、`KURUMI_HOME` で変える。

```sh
bun install
# 秘密は標準入力で渡す。引数には載せない
printf %s "$CLAUDE_CODE_OAUTH_TOKEN" | bun run kurumi connection add anthropic
printf %s "$GITHUB_PAT" | bun run kurumi connection add github
bun run kurumi connection list
bun run kurumi run -c anthropic -c github 'kurumi-sandbox の README を読んで要約して'
bun run kurumi connection remove github
```

- `connection add <template>` の雛形は `anthropic`（`api.anthropic.com`）と `github`（`github.com` と `api.github.com`）。`--name` で別の名前を付けられる。
- `run` は、`-c` で名指した Connection の宛先にだけ秘密を付ける。モデルの API も Connection なので、`-c anthropic` が要る。
- 初めての `run` はエージェントのイメージを build する（数分かかる）。イメージのタグは `packages/agent/images/agent-sandbox/` の中身の hash で決まる。
- 返事は標準出力に、作業場所の path と、Credential Gateway が断った要求は標準エラーに出る。作業場所は `<Kurumi Home>/runs/<id>/work` に残る。

## 1 回の Run

1. Connection の保管から、名指した Connection の秘密を読む（`packages/connections`）。
2. Credential Gateway を `127.0.0.1` の空いている port で起こし、Run だけのプロキシの資格情報を決める（`packages/credential-gateway`）。
3. 外へ出る経路の無い `--internal` のネットワークと、そこへ繋いだ秘密を持たない中継を作る（`packages/agent/src/sandbox.ts`）。
4. Claude Agent SDK の `query()` が、CLI をそのネットワークのコンテナで動かす（`packages/agent/src/agent.ts`）。
5. 終わったら、コンテナ・中継・ネットワーク・Credential Gateway を消す。

## 守っていること

- コンテナには本物の秘密を渡さない。CLI と `gh` には偽の値を渡し、Credential Gateway がクライアントの認証ヘッダーを本物の値に置き換える。
- コンテナは `--read-only`、`--cap-drop ALL`、`no-new-privileges`、ホストの利用者の uid で動く。外の名前は引けず、外へ出る経路は中継と Credential Gateway だけである。
- Credential Gateway は、プロキシの資格情報を持たない要求を `407`、名指した Connection の宛先でない `CONNECT` と平文の HTTP を `403` で断る。宛先の TLS は Kurumi の CA の証明書で終え、上流へは宛先の名前で証明書を確かめて送る。
- 秘密は `connections.db` に AES-256-GCM で封をして置き、鍵は隣の `connections.key`（0600）に置く。
- SDK の `settingSources: []` と `strictMcpConfig` で、エージェントが書ける作業場所の設定・hooks・MCP を読ませない。

## 作業場所を開くときの注意

作業場所の中身はエージェントが書いたもので、信頼しない。コンテナが書いたファイルはホストでは利用者の持ち物に見えるので、git の `safe.directory` の検査が効かない。エージェントが `.git/config` に `core.fsmonitor` などを書いていると、ホストで `git status` を流しただけでそのコマンドがホストで動く。作業場所の repo は、`.git/config` を読んでから git を流す。

## 試験

```sh
sh scripts/check-test.sh                                   # docker の要らない試験
KURUMI_DOCKER_CHECKS=1 bun test apps/host/src/isolation.test.ts   # 本物の Docker での隔離
CLAUDE_REAL_TOKEN=<sk-ant-oat…> bun test apps/host/src/real.test.ts # 本物の Claude Code での 1 回の Run
```
