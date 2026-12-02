# @kurumi/credential-gateway

ホストのプロセスの中で動く HTTP の転送プロキシ。コンテナにはターンごとの偽のトークンだけを渡し、本物の資格情報はここで差し込む。`127.0.0.1` だけで待つ。

## 動き

- クライアントは `HTTPS_PROXY=http://turn:<token>@127.0.0.1:<port>` で繋ぐ。トークンが無い、または知らないと `407` と `Proxy-Authenticate` を返す。
- `CONNECT` の宛先が `api.anthropic.com`、`github.com`、`api.github.com` の 443 のときだけ復号し、`Authorization` を宛先ごとの規則で差し替える（Bearer の OAuth トークン、`x-access-token:<PAT>` の Basic、Bearer の PAT）。差し込むのは、トークンを登録したときの Agent に割り当てた資格情報だけで、`api.anthropic.com` にはモデルのトークン、ほかの 2 つには GitHub のトークンを使う。その用途の割り当てが無い Agent のターンには、何も差し込まない。クライアントの `authorization`、`x-api-key`、`proxy-authorization` は捨てる。宛先は `CONNECT` の宛先で決め、`Host` ヘッダーでは決めない。
- ほかの `CONNECT` は復号しない tunnel、絶対形式の平文 HTTP は資格情報なしで転送する。宛先の名前は DNS で引き、loopback、private、link-local、CGNAT、ベンチマーク用、マルチキャスト、予約済み、未指定、IPv6 の ULA・link-local・IPv4 互換・NAT64・6to4・マルチキャスト・zone 付き、IPv4 を写した IPv6、ホスト自身のインターフェースの番地のどれかなら `403` を返して繋がない。検査した IP にそのまま繋ぐ。断った要求も通した要求も、`ports.records` を通して Instance の DB の `gateway_requests` に 1 行残す（送る前に 1 回書き、結果で 1 回直す。書けなければ送らない）。本文は大きさと SHA-256 だけ、クエリは名前だけで、トークンと資格情報は入らない。標準出力に出る `GatewayLog` は、Turn に結び付かない出来事（407、400、取り消し）だけである。
- `revoke(token)` は、そのターンの tunnel、平文の転送、復号中の stream をすべて切り、以後その token を `407` にする。

## API

```ts
import { ensureCa } from '@kurumi/credential-gateway/ca'
import { startCredentialGateway } from '@kurumi/credential-gateway/gateway'

const ca = yield* ensureCa(dir) // { certPem, keyPem, certPath, bundlePath }
// credentials: Map<Agent の名前, { model?: string; github?: string }>
// ports: 口（Connection、Assignment、記録）。Turn に結び付かない出来事だけが log に出る
const gateway = yield* startCredentialGateway({ port: 0, ca, credentials, ports, log })
yield* gateway.register({ token, turnId, agent })
yield* gateway.revoke(token)
```

- `ensureCa(dir)` は `dir/ca.key`（0600）と `dir/ca.crt` を無ければ作り、`bundlePath` に `tls.rootCertificates` と Kurumi の CA を連結して書く。コンテナの `SSL_CERT_FILE` などにはこの束を使う。tunnel の宛先は本物の証明書なので、CA だけの束では通らない。openssl は `/usr/bin/openssl`（なければ PATH の `openssl`）を使う。
- `startCredentialGateway` は `Scope` が閉じると止まる。試験用に `upstreams`（キー `host:port` の宛先ごとの上流の基底 URL）と `connectTo`（tunnel と平文の宛先）を差し替えられる。

## 試験

`bun test packages/credential-gateway`。`curl` と `openssl` が要る。上流は loopback の偽物で、外のサービスには繋がない。
