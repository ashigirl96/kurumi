# Kurumi の Host・CLI・Web

Kurumi は 3 つの実行単位で動く。Host が唯一の実行主体で、CLI と Web は同じ Host API（`packages/host-api`）を通して Host を操作し、状態を読む。CLI と Web はドメインの処理も永続化も持たない。

| 実行単位 | 場所 | 役目 |
| --- | --- | --- |
| Host | `apps/host` | Effect の HttpApi のサーバー。Connection の保管、Run の実行と状態、Credential Gateway とサンドボックスを持つ |
| CLI | `apps/cli` | Effect CLI。引数と標準入出力だけを受け持つ |
| Web | `apps/web` | React と UI SDK（`@ui-sdk/react`）の画面と、それを配る Bun のサーバー。開発者が Host の状態を見て操作する |

## 起動

前提は Docker Desktop for Mac と Bun。Kurumi Home の既定は `~/.kurumi` で、`KURUMI_HOME` で変える。

```sh
bun install
bun run host                      # Host を 127.0.0.1:7420 で起こす（KURUMI_HOST_PORT で変える）
bun run web                       # 別の端末で。端末に出る http://localhost:5173/#token=… を開く（KURUMI_WEB_PORT で変える）
bun run kurumi status             # 別の端末で。CLI は KURUMI_HOST_URL（既定 http://127.0.0.1:7420）に繋ぐ
```

Host は起動のたびに Host API のトークンを `<Kurumi Home>/host-token`（0600）に書く。CLI はそれを読んで Host API を呼ぶ。Web のサーバー（`apps/web/src/server.ts`）は `/api` を Host に中継し、そのときにトークンを付ける。ブラウザにはトークンを渡さない。中継するのは、起動時に出す入場の URL（`<Kurumi Home>/web-token`、0600 から作る）を開いたページが、`x-kurumi-web-token` ヘッダーを付けた要求だけである。ページは URL の `#token=` を `localStorage` に移してアドレスバーから消す。Web は入場の URL を、標準出力が端末のときだけ出し、いつも `<Kurumi Home>/web.webloc`（0600）に書く。クッキーはポートを区別せず `localhost` のほかのポートにも送られるので使わない。入場のトークンを替えるときは、`web-token` を消して Web を起こし直す。Web を 5173 のほかの port で開くなら、Host を `KURUMI_WEB_ORIGIN=http://localhost:<port>` を付けて起こす。

## 操作

CLI と Web は同じ操作を持つ。

| 操作 | CLI | Web |
| --- | --- | --- |
| Host の状態 | `kurumi status` | Host |
| Connection の一覧・雛形 | `kurumi connection list`・`kurumi connection templates` | Connections |
| Connection を足す | `printf %s "$TOKEN" \| kurumi connection add anthropic [--name <名前>]` | Connections の add |
| Connection を消す | `kurumi connection remove <名前>` | Connections の remove |
| Run を始める | `kurumi run start -c anthropic [-c github] [--detach] '<プロンプト>'` | Runs の start |
| Run の一覧・詳細 | `kurumi run list`・`kurumi run show <id>` | Runs |

- 秘密は CLI では標準入力、Web では入力欄から Host に渡す。Host はどの応答にも秘密を入れない。
- `run start` は Run が終わるまで待ち、返事を標準出力に、Credential Gateway が断った要求を標準エラーに出す。`--detach` は始めたらすぐ戻る。
- Run の状態は Host のメモリにあり、Host を止めると消える。Host を止めると、走っている Run を中断し、コンテナ・中継・ネットワーク・Credential Gateway を消してから終わる。作業場所は `<Kurumi Home>/runs/<id>/work` に残る。

## 1 回の Run

1. Host API の `POST /api/runs` を Kurumi のサービスが受け、名指した Connection の秘密を保管から読む。モデルの API の Connection が無ければ断る。
2. Run を `running` で記録して応答し、裏の fiber で残りを進める。
3. Credential Gateway を `127.0.0.1` の空いている port で起こす（`packages/credential-gateway`）。
4. `--internal` のネットワークと、秘密を持たない中継を作る（`packages/agent/src/sandbox.ts`）。
5. Claude Agent SDK の `query()` が、CLI をそのネットワークのコンテナで動かす（`packages/agent/src/agent.ts`）。Gateway の出来事は Run に積む。
6. 終わったら、結果を `succeeded` か `failed` で記録し、コンテナ・中継・ネットワーク・Credential Gateway を消す。

## 守っていること

- Host は `127.0.0.1` だけで待ち、Kurumi Home のトークンが無い要求を 403 で断る。Docker Desktop ではどのコンテナからも `host.docker.internal` でホストの `127.0.0.1` に届くため。
- Host は、自分の番地でない `Host` ヘッダー（DNS rebinding）と、許した Web の出自でない `Origin`（ほかのサイトのページ）の要求も 403 で断る。Web のサーバーはトークンを付けて中継するので、ほかのサイトのページはここで止める。Web のサーバーは、入場のトークンが無い要求と、自分の番地でない `Host` ヘッダーの要求を中継しない。コンテナからは Web のサーバーにも届き、ヘッダーも偽れるため。
- コンテナには本物の秘密を渡さない。CLI と `gh` には偽の値を渡し、Credential Gateway がクライアントの認証ヘッダーを本物の値に置き換える。
- コンテナは `--read-only`、`--cap-drop ALL`、`no-new-privileges`、ホストの利用者の uid で動く。外の名前は引けず、外へ出る経路は中継と Credential Gateway だけである。
- Credential Gateway は、プロキシの資格情報を持たない要求を `407`、名指した Connection の宛先でない `CONNECT` と平文の HTTP を `403` で断る。
- 秘密は `connections.db` に AES-256-GCM で封をして置き、鍵は隣の `connections.key`（0600）に置く。
- SDK の `settingSources: []` と `strictMcpConfig` で、エージェントが書ける作業場所の設定・hooks・MCP を読ませない。

## 作業場所を開くときの注意

作業場所の中身はエージェントが書いたもので、信頼しない。コンテナが書いたファイルはホストでは利用者の持ち物に見えるので、git の `safe.directory` の検査が効かない。エージェントが `.git/config` に `core.fsmonitor` などを書いていると、ホストで `git status` を流しただけでそのコマンドがホストで動く。作業場所の repo は、`.git/config` を読んでから git を流す。

## 試験

```sh
sh scripts/check-test.sh                                          # docker の要らない試験（Host API と CLI は本物の Host を起こす）
KURUMI_DOCKER_CHECKS=1 bun test apps/host/src/isolation.test.ts   # 本物の Docker での隔離
CLAUDE_REAL_TOKEN=<sk-ant-oat…> bun test apps/cli/src/real.test.ts # CLI から Host を通した、本物の Claude Code での 1 回の Run
```
