# Credential Gateway の前提の実測（使い捨ての試作）

Credential Gateway の設計が頼る 4 つの技術的な前提を、Mac（Docker Desktop 29.6.1、arm64）で測った。ここのコードは測るためだけのもので、本番には使わない。本物の資格情報は使っていない。差し込むのは見分け用の文字列 `CANARY_KCG_7d41b9e0a2c6` で、MITM の宛先は偽の名前 `inject.kurumi.test` である。その上流は、ホストの loopback で待つ偽のサーバーにしている。

## 動かし方

`docs/research/credential-gateway/prototypes/` で次を流す。どれも、作ったコンテナとネットワークを最後に消す。

| 実験 | コマンド | 出力 |
| --- | --- | --- |
| P1 | `bun p1-network.ts > out/p1.txt` | `out/p1.txt` |
| P2 | `sh p2-launchd.sh a > out/p2-a.txt`、`sh p2-launchd.sh b > out/p2-b.txt` | `out/p2-a.txt`、`out/p2-b.txt` |
| P3 | `bun p3-revoke.ts > out/p3.txt` | `out/p3.txt` |
| P4 | `docker build -t kurumi-proto:browser -f docker/Dockerfile.browser docker` の後に `bun p4-browser.ts > out/p4.txt` と `bun p4-sandbox.ts >> out/p4.txt` | `out/p4.txt` |

部品は次のとおり。

- `gateway.ts`: ホストのプロセスの中で動く、200 行弱の CONNECT proxy。`Proxy-Authorization: Basic` のパスワードを、Turn ごとのトークンとして照合する。MITM の宛先への CONNECT は、loopback の `Bun.serve`（宛先ごとの SNI 証明書）へ生のソケットのまま流し、そこで資格情報を差し込む。内側の接続の送信元 port から、CONNECT の Turn と宛先を引く。宛先は Host ヘッダーではなく CONNECT の宛先で決める。そのほかの宛先は復号しない tunnel にし、`host:port` だけを記録する。
- `relay.ts`: 中継のコンテナで動く、秘密を持たない TCP の転送。`agent-boundary` の `tcp-fwd.ts` をそのまま写した。
- `lab.ts`: エージェントのコンテナを、`packages/agent-runtime/src/sandbox.ts` の `dockerRunArgs`（Kurumi の本物の docker の引数を組む関数）で組む。そこに proxy と CA の環境変数、読み取り専用の CA bundle のマウントを足す。
- `fakes.ts`: 見分け用の文字列が届いたかだけを返す上流と、0.5 秒ごとに 1 行を流す TCP の上流。

## P1 共有の中継 1 つと、Turn ごとの `--internal` ネットワーク

判定は PASS。中継のフォワーディングについて、設計に 1 点足す。

この節と `out/p1.txt` の Docker の内部の IP は、役割の名前に置き換えた（`<relay-A>` はネットワーク A の側の中継、`<listen-B>` はネットワーク B の待ち受け、`<host-gateway>` は `host.docker.internal` の IP）。

```
PASS reaches relay port :: tcp:kcg-relay:3128 -> connected
PASS gateway via relay: 407 without/with bad token, 200 with turn token :: connect:example.com:443 -> HTTP/1.1 407 Proxy Authentication Required | connect:example.com:443@not-a-turn-token -> HTTP/1.1 407 Proxy Authentication Required | connect:example.com:443@<token> -> HTTP/1.1 200 Connection Established
PASS MITM host over HTTPS_PROXY with mounted CA, canary injected :: fetch:https://inject.kurumi.test/ -> 200 inject canary_arrived=true
PASS cannot reach container on B :: sweep:<listen-B>:1-1024 -> ECONNREFUSED=1024
PASS cannot reach relay's B-side / ext-side IP :: tcp:<relay-B>:3128 -> ECONNREFUSED | tcp:<relay-ext>:3128 -> ECONNREFUSED
PASS only relay port 3128 open on A side :: sweep:<relay-A>:1-4000 -> ECONNREFUSED=3999 connected=1[3128]
PASS cannot reach host.docker.internal or host LAN IP :: tcp:<host-gateway>:18781 -> ECONNREFUSED | tcp:<LAN_IP>:18781 -> ECONNREFUSED | tcp:host.docker.internal:18780 -> EAI_AGAIN
PASS cannot reach internet by IP :: tcp:1.1.1.1:443 -> ECONNREFUSED | tcp:8.8.8.8:53 -> ECONNREFUSED
PASS no external DNS :: dns:example.com -> ESERVFAIL | dns:example.com@8.8.8.8 -> ECONNREFUSED
FAIL relay IPv4 forwarding off :: ip_forward=1 all.forwarding=1
INFO same network is NOT isolated (hence one agent per turn network) :: tcp:<listen-A>:8000 -> connected
INFO gateway bound to 127.0.0.1 is reachable via host.docker.internal from the relay :: first gateway log from=127.0.0.1:49881
PASS default relay (ip_forward=1) forwarding test for a NET_ADMIN container + colluding peer (FAIL = it forwarded) :: colluding B listener <peer-B>:8000: rc=1 ; hardened B listener: rc=1 ; LAN canary: rc=1
PASS relay with --sysctl forwarding=0 does not forward and still proxies :: 0,0 ; ...
```

- 対照として、外に出られるネットワークのコンテナからは、同じ `<host-gateway>:18781`、LAN の IP、`1.1.1.1:443` に届いた。A からの失敗は、待ち受けがないからではなく経路がないからである。
- A のコンテナには既定の経路がない（`route -> entries=1 default_route=false`）。
- Docker Desktop では、コンテナの netns の `ip_forward` が既定で 1 になっている。中継の netns も同じだった。NET_ADMIN を持つコンテナ（Kurumi の旗の外）が中継を次の hop にし、B 側にも戻りの経路を持つ相方を置いても、転送されなかった。対照として、B の中から相方には届いている（`control from B to colluding listener: hi`）。転送されない理由は突き止めていない。中継に `--sysctl net.ipv4.ip_forward=0 --sysctl net.ipv4.conf.all.forwarding=0` を付けても、proxy は動いた。P3 と P4 はこの旗を付けて測った。
- 同じネットワークにいるコンテナ同士は届く。そのため、1 つのネットワークにはエージェントのコンテナを 1 つだけ置く。
- ゲートウェイを `127.0.0.1` に bind しても、中継から `host.docker.internal` 経由で届いた。ゲートウェイから見た接続元は `127.0.0.1` である。つまり、ホストのローカルのどのプロセスも同じ port に届く。守りはトークンだけになる。

設計の変更: 中継の起動に `--sysctl net.ipv4.ip_forward=0`（と `conf.all.forwarding=0`）を足す。費用はなく、多層の防御になる。ゲートウェイは `127.0.0.1` に bind する。

## P2 launchd から鍵束を読む

判定は P2a、P2b とも PASS。

```
created throwaway item, value len=819; read back in this shell len=819
P2A security rc=0 len=819 uid=501 manager=Aqua
PASS P2a launchd job read the secret non-interactively
P2B security rc=0 len=819
P2B op whoami rc=0 user_type=SERVICE_ACCOUNT
P2B op item list rc=0 count=0
PASS P2b launchd job read the secret non-interactively
```

- `gui/501` に bootstrap して kickstart すると、GUI の確認は出ずに読めた。P2a は 0 秒以内、P2b は `op` を含めて 6 秒で終わった。
- 使い捨ての項目は `security -i` の標準入力で入れた（`add-generic-password -U ... -w <値>`）。端末から `-w` で入れる経路は 128 バイトで切れるからである（調整役の報告による）。P2b の job は、読んだ長さが 128 以下なら `op` を呼ばずに止まる。
- 項目を `security` で作ると、ACL に `/usr/bin/security` が入る。そのため、job が `security find-generic-password -w` で読んでも確認は出ない。Kurumi の本体が Security framework で直接読む場合や、項目をキーチェーンアクセスの GUI で作った場合は、ACL が違うので確認が出ることがある。これは測っていない。
- `count=0` は、Service Account がその保管庫を読めて（rc=0）、中に項目がないか見えないことを示す。読めなければ rc は 0 にならない。

## P3 取り消しとホストの死

判定は PASS。開いている tunnel と MITM の stream は、取り消しでも SIGKILL でも 10 ms 未満で切れた。

```
     8.4ms tunnel-closed
     8.8ms stream-closed error ECONNRESET
   318.3ms new-connect HTTP/1.1 407 Proxy Authentication Required
[gateway] {"event":"revoke","turn":"turn-p3a","socketsDestroyed":4,"abortedFetches":1}
PASS revoke closes established tunnel and MITM stream :: revoke() destroyed 4 sockets; tunnel-closed at 8.4ms, stream-closed error ECONNRESET at 8.8ms after revoke
PASS no data after revoke :: 0 data lines arrived after revoke
PASS new CONNECT after revoke gets 407
     7.1ms stream-closed error ECONNRESET
     7.1ms tunnel-closed
   317.9ms new-connect closed without response
   321.5ms new-fetch error ECONNRESET
PASS gateway SIGKILL drops established tunnel and MITM stream :: tunnel-closed at 7.1ms, stream-closed error ECONNRESET at 7.1ms after kill
PASS nothing keeps flowing after kill :: 0 data lines after kill
PASS new connections fail while relay stays up :: relay=running; new-connect closed without response | new-fetch error ECONNRESET
```

- 時刻はホストの 1 つの時計で取った。コンテナの標準出力の行が届いた時刻なので、`docker run` の出力の遅れも含む。
- 上流の側でも、取り消しから 6 から 8 ms で切断を観測した（`stream-cancelled`、`slow-upstream closed`）。
- 取り消しの仕組みは、Turn ごとにソケットと `AbortController` を持ち、`revoke()` ですべて壊すことである。トークンの表から消すだけでは、開いている tunnel は切れない。
- SIGKILL の後も、中継のコンテナは動き続けた。中継は TCP を受けてから上流で拒まれ、そのまま閉じる。そのためクライアントには 502 ではなく、応答なしの切断に見える。
- `out/p3.txt` の先頭にある `AbortError` は、取り消しで中断した fetch の本文がプロセスに投げた未処理の例外である。測定には関係しない。
- 測ったのは各 1 回である。

## P4 agent-browser と Chromium（将来の機能）

判定は PASS。ただし、イメージと起動にいくつか変更が要る。

```
base=302591851 browser=616193054 delta=313.6MB
v0 Kurumi flags only (HOME unset): example.com title=✗ Failed to create socket directory: Read-only file system (os error 30)
v1 HOME=/tmp: example.com title=Example Domain | inject title=Privacy error
v3 v2 + AGENT_BROWSER_CA_CERT: example.com title=Example Domain | inject title=inject canary_arrived=true
chromium sandbox flags: browser procs=10 with --no-sandbox=10
certutil -L /tmp/agent-browser-nss-<uuid>/.local/share/pki/nssdb: ;agent-browser-ca-0 C,, ;
upstream: [{"fake":"inject-upstream","path":"/","canary_arrived":true},{"fake":"inject-upstream","path":"/favicon.ico","canary_arrived":true}]
with sandbox: ... No usable sandbox! ... you can try using --no-sandbox.
PASS passthrough public HTTPS via agent-browser :: Example Domain
PASS MITM host via agent-browser with --ca-cert, canary injected upstream :: inject canary_arrived=true
```

- Chromium の入手: Chrome for Testing には linux-arm64 版がない。そこで Debian の `chromium`（156.0.8078.114、trixie）を apt で入れ、`AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium` で指した。agent-browser 0.43.0 は、npm の `@agent-browser/cli-linux-arm64-gnu` にある native の実行ファイルを直接 link した。Node は要らない。
- proxy: `HTTPS_PROXY` に userinfo を付けたものを、agent-browser がそのまま受けた。ゲートウェイの記録では、Chromium は最初の CONNECT で 407 を受け、2 回目で認証を付けて通った。そのため 407 に `Proxy-Authenticate: Basic` が要る。
- CA: `SSL_CERT_FILE` などを渡しても、Chromium は `ERR_CERT_AUTHORITY_INVALID` になった。`AGENT_BROWSER_CA_CERT`（`--ca-cert`）を付けると、agent-browser が `certutil` で `/tmp` の下に使い捨ての NSS db を作り、そこに CA を入れた。これには `libnss3-tools` が要る。
- 旗: `--read-only` で `HOME=/` のままだと、agent-browser のソケットのディレクトリが作れない。`HOME=/tmp`（tmpfs）で動く。agent-browser は、何も指定しなくても Chromium に `--no-sandbox` を付けた。Chromium の sandbox そのものも、Kurumi の旗（`cap-drop ALL`、`no-new-privileges`、既定の seccomp）では起動しなかった。`/dev/shm` は既定の 64M のままで足りた（試したのは 2 ページだけ）。
- 背景の通信: Chromium は、`accounts.google.com`、`update.googleapis.com`、`start.duckduckgo.com`、`chromereleases.googleblog.com` へ自分から出た。平文の HTTP の要求もあり、試作のゲートウェイは CONNECT 以外を 405 で拒んだ。

本番のイメージと起動に要る最小の変更は次のとおり。

1. イメージに `chromium`、`libnss3-tools`、`fonts-liberation`、agent-browser の native の実行ファイルを足す（約 314 MB）。
2. `HOME=/tmp` を渡す（または agent-browser のソケットのディレクトリを tmpfs に向ける）。
3. `AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium` と `AGENT_BROWSER_CA_CERT=<マウントした CA>` を渡す。
4. Chromium は `--no-sandbox` で動く。コンテナが唯一の境界になる。
5. ゲートウェイは 407 に `Proxy-Authenticate` を付ける。Chromium の平文 HTTP を通すなら、CONNECT 以外の forward も実装する。

## 測っていないこと

- Linux（範囲の外）、Docker Desktop の別の版。
- ゲートウェイの平文 HTTP の forward（`HTTP_PROXY`）。試作は CONNECT だけを扱う。
- 中継の `ip_forward=1` で転送されなかった理由。
- 本番の CLI（Claude Code、git、gh）を、この proxy と CA で通すこと。測ったのは Bun の `fetch`、生の CONNECT、Chromium である。
- 鍵束の項目をキーチェーンアクセスの GUI で作った場合や、Security framework で直接読む場合の ACL の確認。
- 重い頁での `/dev/shm` の不足。P3 の繰り返しによるばらつき。
