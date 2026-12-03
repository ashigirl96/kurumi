# @kurumi/credential-gateway

ホストのプロセスの中で動く HTTP の転送プロキシ。コンテナにはターンごとの偽のトークンだけを渡し、本物の資格情報はここで差し込む。`127.0.0.1` だけで待つ。

## 動き

- クライアントは `HTTPS_PROXY=http://turn:<token>@127.0.0.1:<port>` で繋ぐ。トークンが無い、または知らないと `407` と `Proxy-Authenticate` を返す。
- `CONNECT` の宛先が、その Agent の CLI の Route に載っている Connection の宛先なら復号し、要求ごとに `handle`（path の検査、Rule、記録、Credential の付与、送信）の 1 本を通す。付ける値と付け方は Connection が持つ（モデルの API と GitHub も同じ。同梱の候補から作る）。クライアントの認証ヘッダーは付け方が落とし、`proxy-authorization` は捨てる。宛先は `CONNECT` の宛先で決め、`Host` ヘッダーでは決めない。
- 予約名 `kurumi.invalid:80` への平文の要求は外へ出さず、`entrance` に渡す。Host はここで Agent の Action の呼び出しを受け、`openCall` で Connector Sandbox の 1 つの呼び出しを開く。Connector の Route の要求は確かめた写し（`routes.connector`）の別名・method・ヘッダーに、MCP の Route の要求は確かめた写し（`routes.mcp`）の URL への 1 つの JSON-RPC に照らして作り直し、CLI の Route と同じ `handle` を通す。
- Connector と MCP の Route の要求の Decision が承認（`ask`）なら、`register` で `interactive` にした Turn だけが、`ports.approvals` を通して利用者に尋ねる。CLI の Route とほかの Turn では断る。
- ほかの `CONNECT` は、Egress Policy が通すときだけ、復号しない tunnel、絶対形式の平文 HTTP は資格情報なしで転送する。宛先の名前は DNS で引き、loopback、private、link-local、CGNAT、ベンチマーク用、マルチキャスト、予約済み、未指定、IPv6 の ULA・link-local・IPv4 互換・NAT64・6to4・マルチキャスト・zone 付き、IPv4 を写した IPv6、ホスト自身のインターフェースの番地のどれかなら `403` を返して繋がない。検査した IP にそのまま繋ぐ。断った要求も通した要求も、`ports.records` を通して Kurumi Home の DB の `gateway_requests` に 1 行残す（送る前に 1 回書き、結果で 1 回直す。書けなければ送らない）。本文は大きさと SHA-256 だけ、クエリは名前だけで、トークンと資格情報は入らない。標準出力に出る `GatewayLog` は、Turn に結び付かない出来事（407、400、取り消し）だけである。
- `revoke(token)` は、そのターンの tunnel、平文の転送、復号中の stream をすべて切り、以後その token を `407` にする。

## API

```ts
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { startCredentialGateway } from '@kurumi/credential-gateway/gateway'

const ca = yield* ensureCa(dir) // { certPem, keyPem, certPath, bundlePath }
// ports: 口（Connection、Assignment、記録、承認）。Turn に結び付かない出来事だけが log に出る
const gateway = yield* startCredentialGateway({ port: 0, ca, ports, log, entrance, callTimeoutMs })
yield* gateway.register({ token, turnId, agent, interactive })
yield* gateway.revoke(token)
```

- `entrance` は `kurumi.invalid:80` への要求を受ける Host の処理。無ければ受けない。`callTimeoutMs` は Connector の 1 つの要求の、送信から応答を読み切るまでの上限（既定は 60 秒、承認を待つ時間は数えない）。`interactive` は会話のある Turn で、省けば false（承認を尋ねない）。
- `makeApprovals({ view, timeout? })`（`./approvals`）は、待っている Approval Request の表を作る。`port` を `ports.approvals` に渡し、`answer` で 1 つの答えを 1 回だけ完了させる。答えが無ければ `timeout`（既定は 15 分）で答えの無い結果にする。

- `ensureCa(dir)` は `dir/ca.key`（0600）と `dir/ca.crt` を無ければ作り、`bundlePath` に `tls.rootCertificates` と Kurumi の CA を連結して書く。コンテナの `SSL_CERT_FILE` などにはこの束を使う。tunnel の宛先は本物の証明書なので、CA だけの束では通らない。openssl は `/usr/bin/openssl`（なければ PATH の `openssl`）を使う。
- `startCredentialGateway` は `Scope` が閉じると止まる。試験用に `upstreams`（キー `host:port` の宛先ごとの上流の基底 URL）と `connectTo`（tunnel と平文の宛先）を差し替えられる。

## 試験

`bun test packages/credential-gateway`。`curl` と `openssl` が要る。上流は loopback の偽物で、外のサービスには繋がない。
