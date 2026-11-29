# Credential Gateway はホストのプロセスの中の転送プロキシにし、秘密は 1Password から Service Account で読む

Kurumi のホストは macOS だけで、Linux は対象にしない。Credential Gateway（資格情報ゲートウェイ）は、ホストのプロセスの中で動く HTTP の転送プロキシにし、`127.0.0.1` で待ち受ける。コンテナには `HTTPS_PROXY` で渡す。資格情報を差し込む `api.anthropic.com`、`github.com`、`api.github.com` だけを Kurumi の私設 CA で復号し、ほかの宛先は復号せずに CONNECT で通し、宛先の名前と port をターンの id と一緒にログに残す。ゲートウェイをホストのプロセスに置くので、ホストが死ぬと通信も止まる。別のプロセスのゲートウェイは、ホストの死の後も古いトークンを通した（境界 REPORT 5 節 U6）。

コンテナはターンごとに作る `--internal` のネットワークに置き、1 つのネットワークにはエージェントを 1 つだけ置く。Docker Desktop for Mac では `--internal` からホストに届かないので、秘密を持たない TCP の中継コンテナを 1 つ置く。中継は、ターンのネットワークに `docker network connect` され、受けた通信をゲートウェイに流すだけで、`--sysctl net.ipv4.ip_forward=0` で起動する。ゲートウェイへの認証は、ターンごとの偽のトークンを `HTTPS_PROXY` の利用者情報に入れて行い、407 には `Proxy-Authenticate` を付ける。ターンが終わると、トークンを消し、そのターンの確立済みの接続をすべて壊す。

本物の資格情報は 1Password の Kurumi の保管庫に置き、保管庫の読み取りだけを持つ Service Account で読む。Service Account のトークンは login の鍵束に置き、Kurumi は起動時に `security find-generic-password` で読む。読めなければ起動しない。

確認の範囲（Docker Desktop for Mac 29.6.1、各 1 回、`docs/research/credential-gateway/prototypes/`）:

- ネットワークの隔離: 別のネットワークのコンテナ、中継のほかの port、`host.docker.internal`、LAN、外の IP、外の DNS には、経路がなく届かなかった。同じネットワークのコンテナ同士は届いた。
- launchd からの読み取り: GUI の確認なしに、鍵束と Service Account で読めた。
- 取り消し: トークンを消してから約 8 ms で、トンネルと復号した stream の両方が切れた。ホストを SIGKILL すると約 7 ms で切れ、中継が動いていても新しい接続は通らなかった。

## Consequences

- ゲートウェイの TLS と HTTP の解析に欠陥があれば、ホストのプロセスごと侵害され、全部の資格情報に届く。
- ゲートウェイの port と鍵束の項目は、同じ利用者で動くほかのプロセスからも届く。守りはトークンだけである。
- `security add-generic-password -w` の端末入力は 128 バイトで値を切る（手で登録したときに見た。記録した出力はない）。長いトークンは `security -i` に、コマンドの行として標準入力から渡す。
- 中継のコンテナでは、IPv4 の転送が既定で有効だった（実測）。起動の旗で切る。
- 応答の中の資格情報の掃除はしない。差し込む先の API が認証ヘッダーを返さないことを、実装の中で確かめる。
- ブラウザを足すときは、イメージに `chromium`、`libnss3-tools`、`fonts-liberation`、agent-browser を足し（約 314 MB）、`AGENT_BROWSER_CA_CERT` で CA を渡す。Chromium は自分の sandbox を使えず `--no-sandbox` で動くので、Chromium が破られたときの守りはコンテナだけになる。Chromium は自分から Google の宛先にも出る（実測）。

追記（2026-11-29）: ゲートウェイは、tunnel と平文の転送の宛先の名前を自分で引き、得た IP が loopback、private、link-local などの範囲か、ホストが居る網（各インターフェースの cidr）の中なら繋がずに 403 を返す。ゲートウェイはホストの上で動くので、宛先を確かめなければ、`--internal` で閉じたホストと LAN に、ゲートウェイを通って届く。引いた IP にそのまま繋ぎ、引き直す間に宛先を変えられないようにする。資格情報を差し込む 3 つの宛先は、この確認の外にある。ホストの公開 IPv4 に繋いだとき、ルーターが折り返す（ヘアピン NAT）環境では、port 転送した LAN の機器に届きうる。ゲートウェイが自分の公開の番地を知らないので、これは残る。
