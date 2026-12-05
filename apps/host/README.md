# @kurumi/host

Kurumi の Host Application。Mac の上で常駐し、Slack から届いた文をエージェントに渡す。ここでは、入れ方・更新の仕方・運用の手順を書く。

1 つの Kurumi Home（Kurumi ホーム）は、1 つの Host として動く。本番と開発は別々の Kurumi Home を使うので、同時に動かせる。同じ Kurumi Home で同時に動く Host は 1 つだけである。用語は [`GLOSSARY.md`](../../GLOSSARY.md) にある。

## 本番と開発の分け方

本番の CLI と Host は、Release（リリース）から動く。Release は、main の 1 つの commit から作った、書き換えないコード・依存・Bun のひと組である。

- Release は `~/.local/share/kurumi/releases/<commit>/` に置く。中身は書き込み権限を外してある。
- symlink の `~/.local/share/kurumi/current` が、今の Release を指す。
- PATH に置く wrapper の `~/.local/bin/kurumi` は、`current` の中の `bun` で CLI を起動する。
- wrapper と LaunchAgent は `bun` に `--no-env-file` を付けるので、作業の directory の `.env` を読まない。

コードは、自分が動いている場所から Kurumi Home を選ぶ。

| コードの場所 | 使う Kurumi Home |
| --- | --- |
| Release | `~/.kurumi` |
| worktree（本体の checkout を含む） | `<worktree>/.kurumi`（git は無視する） |

Kurumi Home は、作られたときに `home.json` に識別子と所有者を記録する。所有者は、Release の系統か、作った 1 つの worktree である。所有者の違うコードは、その Kurumi Home を開かずに止まる。

- `KURUMI_HOME` を設定すると、選んだ Kurumi Home の代わりにその directory を使う。空か、まだ無い directory なら、CLI は動いているコードの系統を所有者として新しい Kurumi Home を作る。
- worktree のコードは、`KURUMI_HOME` で `~/.kurumi` を指しても止まる。
- `kurumi update` は `KURUMI_HOME` を読まず、いつも `~/.kurumi` を更新する。`current`・wrapper・LaunchAgent は機械に 1 つずつしか無いためである。
- `home.json` が無く、空でない directory は、どのコードも開かない。
- `KURUMI_USER_HOME` を設定すると、`~` の代わりにその directory を使う。`~/.kurumi`、`~/.local/share/kurumi`、`~/.local/bin/kurumi`、`~/Library/LaunchAgents` がすべてその下に移る。本物での確認を本番から隔てるときにだけ使う。

本番では、CLI を PATH の `kurumi <command>` で流す。開発では、worktree の root から `bun run kurumi <command>` で流す。`kurumi` を引数なしで流すと、使い方の一覧が出る。

## 1. 新しい Mac に入れる

入っている CLI から流す `kurumi update` は、今の Release を作った clone の git の置き場所（`release.json` の `source`）で `git fetch` する。その clone は消さない。

1. Docker Desktop を起動する。
2. repo を clone し、clone の root で `bun install` を流す。
3. clone の root で、次を流す。

   ```sh
   bun run kurumi update
   ```

4. `~/.local/bin` を PATH に足す。
5. 新しいシェルで `kurumi show` を流し、`host: stopped` と既定の Agent の `agent kurumi` が出ることを確かめる。DB と既定の Agent は、3 の `kurumi update` が作ってある。

`~/.kurumi` は、無いか空でなければならない。`home.json` の無いファイルがあると、更新は `has no owner record` で止まる。

## 2. 資格情報を登録する

モデルの API・GitHub・Slack の app の Credential は、どれも Connection（接続）に入れる。値は保管に封をして置く。

提供元での値の作成から、1Password の保管庫への格納、Connection への登録、取り消しまでの手順と script は、Skill の [`setup-kurumi`](../../.claude/skills/setup-kurumi/SKILL.md) にある。

### モデルの API と GitHub を Connection にする

Kurumi が同梱する候補（`anthropic` と `github`）から Connection を作る。利用者は、見せられた宛先と付け方を確かめるだけでよい。

```sh
kurumi connection add claude --from anthropic
kurumi connection add gh --from github
kurumi assignment add claude --agent kurumi --cli --allow
kurumi assignment add gh --agent kurumi --cli --allow
```

- 候補の宛先・付け方・CLI の Route・確かめ方を表示し、端末なら `y/N` で確かめる。端末でなければ `--yes` が要る。値は端末では画面に出ない入力、端末でなければ標準入力の行で受ける。値の頭は、`anthropic` が `sk-ant-oat`、`github` が `github_pat_` でなければ拒む。
- 登録のとき、`github` は提供元（`GET api.github.com/user`）に問い合わせて値を確かめ、答えたアカウントを Connection に残す。拒まれた値は何も書かずに断る。`connection replace` は同じ確かめを通し、別のアカウントの値への置き換えを断る。
- `anthropic` には提供元に問い合わせる確かめが無い。定額プランのトークンを Claude Code の外から直接モデルの API に送らない決まりがあるためで、頭の確かめだけを行い、アカウントは残さない（置き換えのアカウントの確かめも効かない）。値が通るかは、Agent の最初のターンで分かる。
- Agent が動くには、`model` の Connection の Assignment が CLI の Route に載って 1 つ要る。無ければ Host は起動せず（終了コード 11）、その Agent の名前を出す。
- GitHub の Connection を CLI の Route に載せていない Agent の `gh` は、偽の `GH_TOKEN` が GitHub に届いて 401 になる。
- GitHub の PAT は Kurumi 専用の Fine-grained PAT にする。対象は検証用などの非公開リポジトリだけに絞り、権限は `Contents`（読み書き）、`Pull requests`（読み書き）、`Issues`（読み書き）、`Metadata`（読み取り）だけにする。`Workflows` と `Secrets` は付けない。

### Slack の app を Connection にする

Slack の app は、app-level のトークン（`xapp-`）と bot のトークン（`xoxb-`）の 2 つの値を 1 つの Connection として持つ。候補 `slack-app` から作り、Channel（Slack の受信と返事）が Connection から値を読む。Credential Gateway の Route には載らないので、Agent の通信が Slack の値を運ぶことはない。

```sh
kurumi connection add slack-prod --from slack-app
kurumi agent set --slack-app slack-prod
```

- 値は、app-level のトークン、bot のトークンの順に、端末では画面に出ない入力、端末でなければ標準入力の行で受ける。
- 登録と置き換えのとき、bot のトークンが `auth.test` を通ること、app-level のトークンで `apps.connections.open` が通る（受信の接続を開ける）ことを確かめ、答えた team と bot の組（`<team_id>-<bot_id>`）を Connection のアカウントとして残す。返された接続の URL には繋がない。どちらかが拒まれたら何も書かずに断る。
- 同じアカウントの 2 つ目の登録は断る。`connection replace` は、別のアカウントの値への置き換えを断る。
- `agent set --slack-app` は、Connection が `slack` の候補から作られたものであることを確かめる。1 つの app は 1 つの Agent にだけ割り当てられる。
- `agent set --no-slack-app` は、Agent から Slack の app を外す。外した Agent は Slack で動かなくなり、app の Connection は `connection remove` で消せる。`--slack-app` と一緒には渡せない。動いている Host は付け替えも外すことも数秒で反映するので、Host を起こし直す必要はない（「動いている Host の Agent の足し引き」に書いた）。前の app の Connection は、外した Agent の Socket Mode が閉じてから消す。無い Agent の名前を渡すと断る。
- 同じ app を 2 つの Host が同時に使わない決まりは、Connection のアカウントから作るロック（`~/.local/share/kurumi/locks/slack-<team_id>-<bot_id>.lock`）で保つ。
- 値の置き換えと停止がいつ効くかは、Host を起こし直さずに、使う場面ごとに決まる。bot のトークンは、次の Slack API の呼び出し（返事、表示、名前の引き直し）から効く。app-level のトークンは、次の Socket Mode の繋ぎ直しから効く。動いている接続は、Slack が切るか途切れて繋ぎ直すまで、古い値のまま続く。すぐ効かせたいときは Host を起こし直す。`connection stop` も同じで、止めた後の API の呼び出しは失敗し、繋ぎ直しは `open-failed` で待ち続ける。

### Connection を操作する

Connection（接続）は、利用者が確かめた宛先と、その宛先へ値を付ける付け方、封をした値のひと組である。Kurumi Home の `connections.db`（SQLite）に置く。名前・サービス・状態・宛先は平文で、値（Credential）だけが AES-256-GCM で封をされる。封の追加の認証データは `connection:<名前>` なので、行の名前を付け替えた封は開かない。

```sh
kurumi connection add inbox --destination api.example.test --header authorization
kurumi connection list
kurumi connection replace inbox
kurumi connection stop inbox
kurumi connection resume inbox
kurumi connection remove inbox
```

- `connection list` は、名前・サービス・状態・Route・宛先を tab 区切りで出す。値は出さない。保管が無ければ何も出さない。
- 状態は、`usable`（使える）、`reconnect`（値を入れ直す必要がある）、`stopped`（利用者が止めた）の 3 つ。
- `connection replace <name>` は、付け方が名指す欄の値を、`connection add` と同じ入力（端末は画面に出ない入力、端末でなければ標準入力の行）で受け、置き換える。空の値は断る。`reconnect` は `usable` に戻り、`stopped` は止めたままになる。付け方の無い Connection は値を持たないので断る。
- `connection stop <name>` は、止めた Connection への要求を、次の要求から `connection-stopped` で断る。`connection resume <name>` で戻す。
- `connection remove <name>` は、保管の書き込みロックを持ったまま、DB で Assignment と Slack の app の割り当てを引き、使われていれば、使っている Agent ごとに外す命令（`assignment remove` か `agent set --no-slack-app`）を名指して断る。DB を開けなければ、消さない。
- 置き換え・停止・再開は、Host を起こし直さなくても、次の要求から効く。Credential Gateway は Connection を写して持たず、要求ごとに保管から読む。Slack の app の Connection が効く時は「Slack の app を Connection にする」に書いた。
- どの操作も、1 つの SQLite のトランザクションで終わる。途中で落ちても、流し直すと同じ結果になる。同時に流しても、どちらの書き込みも残る。

#### 鍵

封の鍵は 32 byte の乱数で、`~/.local/share/kurumi/keys/<Kurumi Home の id>.key`（`KURUMI_USER_HOME` に従う）に 0600 で置く。置き場の `keys/` は 0700 である。鍵の場所だけを変える設定は無い。

- 保管と鍵を作るのは、状態を変える命令（`connection add` など）、`kurumi migrate`、`kurumi update` だけである。Host と読み取りの命令は作らない。
- 保管があって鍵が無いか合わないとき、Host は終了コード 14 で起動を止め、状態を変える命令と読み取りの命令も止まる。新しい鍵は作らない。出る案内の抜け道は 2 つである。
  1. 鍵のファイルを元の場所に戻す。
  2. `kurumi connection discard-credentials --yes` を流す。古い鍵なしで動き、新しい鍵を作り、保管の値を全部捨てる。値を持っていた Connection は `reconnect` になる。名前・宛先・Assignment・Rule は残るので、`kurumi connection replace <name>` で値だけを入れ直す。Host は起動時に読んだ鍵を持ち続けるので、Host が動いていれば（`host.lock` が取れなければ）断る。Host を止めてから流し、終わってから起こす。途中で落ちたら、もう一度流すと収束する。
- 鍵の場所が Kurumi Home の内側になる設定（`KURUMI_USER_HOME` を Kurumi Home の中に向けた場合など）は、実体の path で比べて、Host も命令も止める。Kurumi Home だけの写しに鍵が付いてくるためである。
- 保管が無いのに Host を起こすと、`kurumi migrate`（本番は `kurumi update`）を案内して終了コード 14 で止まる。

#### 暗号化が守らない相手

- 同じ利用者として動くプロセス。鍵のファイルも保管も、その利用者が読める。
- 鍵を含むホーム全体の backup。鍵と保管を一緒に持ち出すと、封は開く。Kurumi は backup に鍵を入れないが、利用者が `~/.local/share/kurumi/` ごと写すなら、その写しは守られない。
- 管理者権限を持つ相手。

### OAuth の Connection

提供元で作った OAuth Client を一度登録し、そこから Connection をいくつでも作る。渡す 2 つの窓口（認可とトークン）だけが Credential の送り先になるので、利用者が自分で打つ。`oauth-client update` で窓口を変えると、`connection reconnect` で確かめ直すまで、その Client の Connection は送らない。

```sh
kurumi oauth-client add acme --client-id <id> \
  --authorization-endpoint https://auth.example.com/authorize \
  --token-endpoint https://auth.example.com/token      # Client の秘密を尋ねる。秘密の無い Client は --public
kurumi connection connect acme-mail --client acme --destination api.example.com --scope mail.read
```

- Google には `oauth-client add` に `--authorize-param access_type=offline --authorize-param prompt=consent` を付ける。付けないと Google は更新用の値を返さず、Connection は access token が切れる 1 時間後に使えなくなる。`--authorize-param name=value` は、Kurumi が決める値を除いて、認可の要求に値を足す。`oauth-client update --authorize-param` は足す値を置き換える。
- `connection connect` は URL を出す。開いて同意すると、提供元は命令を流した機械の `http://127.0.0.1:<port>/callback` に戻る。提供元にはこの戻り先を登録する。`--port <port>` で port を決められる。ブラウザの無い機械では、ブラウザのある機械から `ssh -L <port>:127.0.0.1:<port> <host>` で戻り先を転送し、そこで URL を開く。
- 提供元が許可を取り消すと、Connection は `reconnect` になり、要求は Host で止まり、Agent が会話で `kurumi connection reconnect <name>` を案内する。再接続しても、名前・Assignment・Rule は残る。
- `connection connect` と `reconnect` は、提供元が更新用の値を返さず、access token に期限があるときに知らせる。
- 許可の長さは提供元で決まる。
  - Google: OAuth の app の公開ステータスが「テスト中」の間、更新用の値は 7 日で切れる。週に 1 回再接続するか、app を公開する。
  - Slack の公式 MCP（PKCE も token rotation も有効にしていない app）: 利用者のトークンに期限は無く、更新用の値も無い。利用者か workspace の管理者が app の許可を外したときだけ再接続する。

### リモートの MCP サーバー

リモートの MCP サーバーは、Connection の Route の 1 つである。MCP のクライアントはネットワークも Credential も持たない Connector Sandbox で動く。Host は要求を 1 つの JSON-RPC のメッセージとして読み、知っている鍵から組み立て直し、ヘッダーとトークンを自分で付けて送る。2 つの読み方で食い違いうる本文（大小違いや重複のキー、バッチ）、知らない method、method の無い本文（サーバーからの問いへの答え）、2 つ目の要求は、送らずに断る。サーバーからの問いには答えない。MCP の版は 2025-11-25 を求め、サーバーが 2025-06-18 を選べばそれでも続ける。ほかの版は断る。POST だけを使う。

```sh
kurumi connection connect mail --mcp https://mcp.example.com/mcp                 # 動的な登録を受けるサーバー。確かめるのは認可サーバーだけ
kurumi connection connect mail --mcp https://mcp.example.com/mcp --client acme   # 自分で登録した Client
kurumi connection route add mail --mcp https://mcp.example.com/mcp              # 別の方法で作った Connection に。道具の定義が変わったら流し直して確かめる
kurumi rule add mail --decision allow --rpc tools/call --tool read_channel
```

- 認可とトークンの要求に `resource=<MCP の URL>`（RFC 8707）を付け、別の resource を名乗るメタデータのサーバーは断る。この値を断るサーバーには、`--client` と一緒に `--no-resource` を付ける。
- 確かめた道具の定義は sha256 で固定する。後で定義が変わった道具は、Rule が許していても、確かめ直すまで承認に回る。広く許した Connection（Default Decision が `allow`）では通し、変わったことを記録して DM を 1 回送る。`initialize` と `tools/list` は、Rule か Default Decision の `deny` が止めない限り通る。Agent は道具を Action として `describe` で見つけ（出力の定義を含む）、ほかの Action と同じく呼ぶ。
- Slack の公式 MCP は動的な登録を受けない。Kurumi の bot の app（「3. Slack の app を作る」）が OAuth の Client を兼ねる。`kurumi slack create-app` が作る app には、利用者の scope（`search:read.public`・`channels:history`・`chat:write`）と戻り先 `http://127.0.0.1:53682/callback` が入り、MCP サーバーが有効で、PKCE は無効になっている（有効にすると app は公開クライアントになり、戻せない）。利用者は `Basic Information` から Client ID と Client Secret を控えて `oauth-client add` に渡す。`connection connect` の `--port` は戻り先に合わせて `53682` にする。Slack は同じ利用者と同じ app に同じトークンを渡すので、開発と本番の Host が 1 つの app を共にすると 1 本のトークンを共にし、片方で取り消すともう片方も止まる。

```sh
kurumi oauth-client add slack-mcp --client-id <id> \
  --authorization-endpoint https://slack.com/oauth/v2_user/authorize \
  --token-endpoint https://slack.com/api/oauth.v2.user.access          # Client の秘密を尋ねる
kurumi connection connect slack-mcp --mcp https://mcp.slack.com/mcp --client slack-mcp \
  --scope 'search:read.public channels:history chat:write' --port 53682
kurumi assignment add slack-mcp --agent kurumi                         # 個人用の Agent ごとに
kurumi rule add slack-mcp --agent kurumi --decision allow --rpc tools/call --tool slack_read_channel
```

- Slack の公式 MCP の Connection は、Kurumi Home に 1 つ作り、Agent には Assignment と Rule で割り当てる。OAuth Client には、消せない既定の Agent `kurumi` の app を使う。ほかの Agent の app を使うと、その Agent を消したときに app と一緒にトークンが効かなくなる。
- この Connection は利用者の名義で、利用者の Slack の見え方を持つ。Rule と Default Decision は、その Agent が動くどの会話のどの発言者にも同じに効くので、`slack-mcp` などの利用者の資格情報は、個人用の Agent（DM と、利用許可が利用者のみの会話で動く Agent）にだけ割り当てる。全員の部屋で使う Agent には別の Agent を作り、割り当てない。

## 3. Slack の app を作る

Slack の app は Agent ごとに作る。1 つの app は 1 つの Agent にだけ属し、app を持たない Agent は Slack の会話を持たない。

```sh
kurumi slack create-app --agent kurumi --name "Kurumi"
```

Slack の設定トークン（App Configuration Token）が Kurumi Home に無いと、Slack の作成の画面が、その Agent の設定を埋めた状態でブラウザに開く。開く URL は標準出力にも出る。`--agent` を省くと既定の Agent の `kurumi`、`--name`（app の表示名）を省くと Agent の名前になる。設定の中身は `packages/slack-channel/src/channel.ts` の `slackManifest` にある。以下の 1〜4 は、この画面から作ったときの手順である。

### 設定トークンで作る

設定トークンを Kurumi Home に置くと、`kurumi slack create-app` と `kurumi agent create` が、ブラウザを使わずに app を作って Agent に結ぶ。

```sh
printf '%s\n%s\n' "$ACCESS_TOKEN" "$REFRESH_TOKEN" | kurumi slack config set   # refresh token は省いてよい
kurumi slack config show     # workspace の id、期限（作り直しで知った値だけ）、refresh token の有無。値は出さない
kurumi slack config remove
kurumi slack create-app --agent work [--name <表示名>] [--icon <png>]
```

- 設定トークンは、Connection ではなく `connections.db` の表 `slack_config` に、Connection と同じ鍵で封をして置く。Assignment にも Credential Gateway の Route にも載らず、Agent のコンテナには渡らない。読むのは CLI と Host だけである。
- 値は標準入力で渡す。1 行目がアクセストークン（`xoxe.xoxp-`）、2 行目が任意の refresh token（`xoxe-`）である。Slack に `auth.test` で確かめ、workspace の id を記録する。
- refresh token を渡すと、この Kurumi Home が持ち主になる。アクセストークンが切れる（12 時間）と、`tooling.tokens.rotate` で作り直して新しい 2 つの値を書き戻す。作り直しは、保管の貸し出しを取った 1 つのプロセスだけが行うので、CLI と Host が同時に作り直しても、片方の値を壊さない。同じ refresh token を、ほかの場所（1Password など）で作り直さない。作り直すと、この Kurumi Home の値が使えなくなる。
- refresh token を渡さないと、作り直さない。切れたら `slack config set` で新しい値を入れるよう案内して止まる。
- `slack create-app` の手順は、1. `apps.manifest.create`（app の id・workspace の id・結ぶ Connection の名前と id を、作った直後に `slack_apps` へ記録）、2. `apps.developerInstall` で bot と app-level のトークンを受ける、3. その 2 つで Slack の Connection `slack-<agent>` を作る（`slack-app` の候補と同じ確かめ）、4. Agent に結ぶ（`agent set --slack-app` と同じ書き込み）、5. `--icon` があれば `apps.icon.set`（失敗は警告にとどめる）。どの手順の後で失敗しても、同じコマンドを流し直すと、記録の app の id から続き、app は 2 つできない。Agent にすでに Slack の app があるときは断る。記録のある app には、app がある workspace の設定トークンだけを使い、別の workspace のトークンでは、作ることも消すことも断って、要る workspace を出す。
- `apps.developerInstall` と `apps.icon.set` は Slack の文書に無い API で、予告なく変わりうる。`apps.developerInstall` が `unknown_method`・`not_allowed` などで断られたら、その名前と、手で続ける手順（app は作って記録してある）を出して止まる。ブラウザで作るには、`kurumi slack config remove` で設定トークンを外すと、`slack create-app` が URL を出す。
- 動いている Host は、作った app を数秒で効かせる（「動いている Host の Agent の足し引き」）。止まっている Host は、起動時に効かせる。

### Slack から Agent を作る

Kurumi が作る app の manifest には、グローバルショートカット「Agent を作る」（`callback_id` は `create_agent`）が入る。押せるのは `kurumi set --slack-user` の利用者だけで、ほかの人には、使えないことを本人にだけ見えるモーダルで伝える（グローバルショートカットには会話が無く、`chat.postEphemeral` を使えない）。

1. 押すと、受けた app の bot が `views.open` で、名前と写し元の Agent（既定は、ショートカットを受けた app の Agent）のモーダルを開く。Kurumi Home に設定トークンが無いときは、`kurumi slack config set` を案内するモーダルだけを開く。
2. 確定すると、Host が名前を確かめる。`nameRule`（`@kurumi/connections/names`）に合わない名前、もうある名前、無い写し元は、欄に `response_action: errors` で返し、モーダルを閉じない。
3. 通れば、Slack への答え（3 秒以内）を返してモーダルを閉じ、その後で Host が `kurumi agent create` と同じ手順（`createAgent`）を Host の中で流す。Host を再起動しない。動いている Host が数秒で新しい Agent を動かし始めたら、新しい bot から利用者に DM が届く。その DM に返事を書くと、新しい Agent が答える。
4. 途中で失敗したら、ショートカットを受けた bot から利用者へ DM が届き、失敗した手順（`agent`・`record`・`connect`・`link`）と、続きを進める CLI のコマンド（`kurumi agent create <名前>`）が書いてある。同じコマンドを流し直すと、記録の app から続く。60 秒たっても Host が動かし始めないときも、同じ bot から DM が届く（理由は Host のログの `agent-rejected`）。

すでにある app にショートカットを足すには、設定トークンを置いて、次を流す。

```sh
kurumi slack update-app [--agent <name>]
```

`slack_apps` に記録のある app（`slack create-app` と `agent create` が作った app）ごとに、`apps.manifest.export` で今の manifest を取り、ショートカットと、それに要る bot の scope `commands`（無いと Slack は manifest を `invalid_manifest` で断る）と、bot がチャンネルに加わった出来事の購読 `member_joined_channel` だけを足して `apps.manifest.update` で当て直す。表示名など、ほかの設定は変えない。続けて、記録の Connection の bot のトークンが `commands` を持たなければ（`auth.test` の `x-oauth-scopes` ヘッダーで見る）、`apps.developerInstall` で入れ直す（ブラウザは要らず、bot のトークンは変わらない）。当て直しの後に入れ直しだけが失敗しても、流し直すと入れ直す。ショートカット・scope・購読が入り、bot のトークンが `commands` を持つ app は変えない。購読の `member_joined_channel` は新しい scope が要らないので、それだけを足すときは入れ直さない。1 つの app が失敗しても、ほかの app は進め、最後に失敗した数で終わる。記録の無い app（URL から手で作った app など）には使えないので、Slack の app の設定の `Interactivity & Shortcuts` で、`callback_id` が `create_agent` のグローバルショートカットを足す。Slack からの削除は扱わない（`kurumi agent remove`）。

- Socket Mode と、App Home の Messages Tab を使う。Interactivity も有効にする（承認依頼のボタンの操作を受けるため）。すでに作った app には、manifest を直して適用しない限り効かない。
- イベントは `message.im`、`message.channels`、`message.groups`（非公開チャンネル）と、bot がチャンネルに加わったことを知る `member_joined_channel` を購読する。
- Slack にスラッシュコマンドは無い。停止とやり直しは管理の CLI で行う。`kurumi conversation stop --conversation <部屋> [--thread <ts>]` は、その会話 1 つのターンと待ちの受信を止める。`kurumi agent stop` は Agent のすべての会話のターンを止める。`kurumi conversation reset --conversation <部屋> [--thread <ts>]` は、その会話の Session だけを新しくし、スレッドの Session には触れない（`--agent` を省くと `kurumi`）。CLI は要求の行を DB に書き、動いている Host が 1 秒以内に読んで実行する。Host が止まっていれば、次の起動で実行する。
- app は Slack の公式 MCP の OAuth Client も兼ねるので、利用者の scope と戻り先が入り、MCP サーバーも有効になる（「リモートの MCP サーバー」）。
- bot の権限は `chat:write`、`im:history`、`im:read`、`channels:history`、`groups:history`、`channels:read`、`groups:read`、`users:read`、`assistant:write`、`commands`（ショートカットに要る）だけである。`*:read` の 3 つは、Agent に伝える会話と送り手の名前を引くために使う。名前を引けないと、名前の代わりに id を伝える。`channels:join` と `channels:manage` は与えないので、bot は自分からチャンネルに入らない。bot を会話に入れるのは Slack の招待（`/invite @<app>`）で、外すのも Slack の操作である。

1. 画面の内容を確かめて app を作り、`Install to Workspace` で導入する。
2. `OAuth & Permissions` の `Bot User OAuth Token`（`xoxb-`）を控える。
3. `Basic Information` の `App-Level Tokens` で、`connections:write` の権限を付けたトークン（`xapp-`）を発行して控える。
4. 2 つの値を、`slack-app` の Connection として登録する（上の「Slack の app を Connection にする」）。

   ```sh
   kurumi connection add slack-prod --from slack-app
   ```

Slack の Free プランで作れる app は 10 個までである。開発用の app は作って使い回し、同時に動かす Host の Agent に 1 つずつ割り当てる。

同じ app に Socket Mode の接続が 2 つあると、Slack は届いたメッセージを振り分けるので、本番が受けるはずのメッセージが別の Host に消える。そのため、Host は app ごとのロックを `~/.local/share/kurumi/locks/` に取る。この置き場所はどの Kurumi Home からも同じなので、本番と開発をまたいでも、同じ app を割り当てた 2 つ目の Host は終了コード 15 で止まる。

## 4. Agent を設定する

DB と既定の Agent（エージェント）`kurumi` は、`kurumi update`（本番）か `kurumi migrate`（開発）が作る。既定の Agent に、モデル・git の名前・Slack の app・割り当てを入れる。

```sh
kurumi agent set \
	--model <モデル名> \
	--git-name Kurumi --git-email <コミットに使うメールアドレス> \
	--slack-app slack-prod
kurumi assignment add claude --cli --allow
kurumi assignment add gh --cli --allow
kurumi set --slack-user <Slack の利用者の id>
kurumi show
```

別の Agent を足すときは、設定トークンを置いていれば `kurumi agent create` が、Agent と Slack の app をまとめて作る。

```sh
kurumi agent create work [--from kurumi] [--icon <png>] [--no-slack-app]
kurumi agent remove work --yes
```

- `agent create` は、`--from`（既定は `kurumi`）の Agent から、モデル・git の名前とメール・モデルの Assignment を写す。ほかの Assignment、Rule、Egress の許可は写さない。Agent の行と写した値は 1 つのトランザクションで書くので、モデルの Assignment の無い作りかけの Agent は残らない。設定トークンがあり、`--no-slack-app` が無ければ、続けて `slack create-app` の手順を流す。設定トークンが無ければ、Slack の app を作らずに案内を出す。
- 失敗したら、同じコマンドを流し直す。Agent の行があって Slack の app が結ばれていなければ、Slack の部分だけを続ける。
- `agent remove --yes` は、走っているターンを止める要求を書き、Kurumi が作った app（`slack_apps` に記録のある app）を `apps.manifest.delete` で消し、記録が持つ id の Connection だけを消し（同じ名前で利用者が作った Connection は消さない）、記録を消し、最後に DB の Agent の行とそれに属する行（会話・Session・ターン・送受信・予定・制御の要求・記録）を消す。`apps.manifest.delete` が `no_permission` を返したときは、Connection の bot のトークンが `auth.test` に通れば、app は生きているとして何も消さずに止まる。利用者が `--slack-app` で自分で結んだ app と Connection は消さない。作業場所と記憶のファイルは消さず、置き場所を出す。既定の Agent の `kurumi` は消せない。記録のある app を消すには設定トークンが要る。途中で失敗したら、流し直すと残りを進める。
- 作った Agent と消した Agent は、動いている Host が数秒で反映し、止まっている Host は起動時に反映する。消した Agent が書いた Agent 全体の停止の要求を Host がまだ処理していなくても、同じ名前で作り直した Agent は、作り直した後の受信とターンを止められない。

Agent の名前は、小文字・数字・単一のハイフンで書く（例 `work`）。名前は Slack のコマンドの名前（`/<name>`）にもなる。手で足すときは、`--agent <name>` を付けて同じように設定する。

```sh
kurumi slack create-app --agent work --name "Kurumi Work"
kurumi connection add slack-work --from slack-app
kurumi agent set --agent work \
	--git-name Kurumi --git-email <コミットに使うメールアドレス> \
	--slack-app slack-work
kurumi assignment add claude --agent work --cli --allow
kurumi assignment add gh --agent work --cli --allow
```

- `kurumi update` と `kurumi migrate` は、DB が無ければ、`~/.kurumi/kurumi.db`（開発は `<worktree>/.kurumi/kurumi.db`）・私設 CA の置き場所・ログの置き場所と、既定の Agent の `kurumi` の置き場所を作り、DB にマイグレーションを当てる。DB の無い Kurumi Home では、DB を使う命令と Host が、この 2 つのコマンドを案内して止まる。
- `agent set` は、`--agent` を省くと既定の Agent の `kurumi` を変える。無い Agent の名前を渡すと、その Agent と、空の設定の置き場所を作る。
- 1 つの Slack の app は、1 つの Agent にだけ割り当てられる。ほかの Agent が持つ app を割り当てようとすると拒む。
- 動いている Host の Agent の足し引き: Host は 1 秒ごとに DB を読み直し、動かす Agent の一覧との差を当てるので、`agent set` の変更は Host を起こし直さなくても数秒で効く。
  - Slack の app を持つ Agent が、起動時と同じ検査（git の名前とメール、設定の置き場所、保管にある Connection、CLI の Route に載ったモデルの Connection がちょうど 1 つ、ほかの Host が同じ app を使っていないこと）を通ると、Host は app の lock を取り、`auth.test` で bot の user を引き、Socket Mode を繋ぎ、未告知の利用許可の依頼と予定の知らせを出す。
  - 通らない Agent は、Host を止めずに動かさない。理由を `agent-rejected` としてログに 1 回出し（理由が変わるとまた出す）、通るようになったら動かす。動いている Agent が検査を通らなくなっただけでは止めない。`assignment remove` と `assignment add` でモデルの Connection を付け替える途中で、走っているターンを巻き込まないためで、このときは `agent-rejected` が `running: true` で出る。
  - Agent から app を外すと（`--no-slack-app`）、Host は Socket Mode を閉じ、待ちの受信を取り消して走っているターンを止め（`kurumi stop --agent` と同じ）、中断の知らせを送り終えてから app の lock を放す。別の app に付け替えた Agent も、外すときと同じく、待ちの受信を取り消して走っているターンを止め（中断の知らせを送り終えてから）、古い接続を閉じてから新しい接続を開く。会話、Session、記録は消さない。
  - モデルと git の名前とメールの変更は、次のターンから効く。起動時の検査と、失敗の終了コードは変わらない。
- Slack の利用者の id（`set --slack-user`）は Kurumi Home に 1 つで、すべての Agent に共通である。替えると、Host を起こし直さなくても、次の受信と次の承認依頼から効く。どの会話で誰の発言に応答するかは、次の利用許可で決める。
- Agent の指示・スキル・サブエージェントは、設定の置き場所 `~/.kurumi/agents/<agent>/config/` に Claude Code の標準の形で置く。

  | 内容 | path（`config/` から） | 読まれ方 |
  | --- | --- | --- |
  | 指示 | `CLAUDE.md` | 追加のディレクトリの `CLAUDE.md` として読まれる |
  | スキル | `skills/<名前>/SKILL.md` | `agent:<名前>` として読まれる |
  | サブエージェント | `agents/<名前>.md` | `agent:<名前>` として読まれる |
  | プラグインの宣言 | `.claude-plugin/plugin.json` | Agent の置き場所を作る命令が `name` を `agent` にして置く。名前空間を決めるので書き換えない |

  コンテナには `/agent-config` に読み取り専用でマウントするので、エージェントは書き換えられない。`CLAUDE.md` とスキルの変更は次のターンから効き、サブエージェントの説明の書き換えは圧縮か次の Session から効く。Workspace（作業場所）、HOME、Session（セッション）ごとの `cfg` に置いた `CLAUDE.md`、スキル、フック、設定は読まない。Claude Code の Auto Memory は止めてある。
- 配布されている Skill（出どころは問わない）は、利用者が `config/skills/` に、ディレクトリごと（`SKILL.md` と、それが参照する `references/` などの隣のファイル）コピーして入れる。次のターンから `agent:<名前>` として使える。Agent は `/agent-config` に書けないので、自分では入れられない。Skill は権限を持たず、Skill に従って出した要求も、ほかの要求と同じ Rule で判断される。取得した Skill は信頼できないデータなので、入れる前に中身を読む。
- 配布物（Claude Code の plugin の形）に付いている設定の扱いは、次のとおりである。`config/` の下に置いたものだけが対象で、`config/` を丸ごと配布物で置き換えると `.claude-plugin/plugin.json` が消えるので、置き換えずに必要なディレクトリだけ足す。

  | 配布物の設定 | 扱い | 理由 |
  | --- | --- | --- |
  | `hooks/hooks.json` のフック | 読む | コンテナの中で、Agent と同じ権限（書けるのは作業場所・HOME・`cfg` と `/tmp` だけで、`/agent-config` は読み取り専用）で動く。Tool Gate の拒否を `allow` と答えても覆せない |
  | `.mcp.json` の MCP サーバー | 読まない（`strictMcpConfig`） | リモートの MCP サーバーは Connection の Route として Connector Sandbox で動かし、Agent の CLI には任せない |

- Agent の Memory（記憶）は、作業場所の `memory/` にエージェントが書く Markdown で、`memory/MEMORY.md` がその目次である。目次と記憶の書き方の案内は、新しい Session の始まりと圧縮の後に、8000 バイトを上限として文脈に入る。resume では入らないので、目次の変更は次の圧縮か次の Session から効く。Host は記憶のファイルを読まない。
- Host が動かすのは、Slack の app を割り当てた Agent だけである。app の無い Agent は設定が足りなくても起動を止めない。
- `--model` は省ける。省くと Claude Code の既定のモデルを使う。app を割り当てた Agent に git の名前とメールアドレス、モデルと GitHub の割り当て、設定の置き場所が無いとき、app を割り当てた Agent が 1 つも無いとき、Slack の利用者が無いとき、Host は終了コード 11 で止まる。
- `--slack-app` に渡せるのは、`slack-app` の候補から作った Connection だけである。

### 会話で動かす（利用許可）

Agent が会話で動いてよいかと、誰の発言で動くかを、Agent と会話の組ごとに Access（利用許可）として決める。値は次の 3 つで、設定していない組は未許可である。

| 値 | 動く発言 |
| --- | --- |
| `none`（未許可） | どの発言でも動かない |
| `user`（利用者のみ） | `set --slack-user` の利用者の発言だけ |
| `everyone`（全員） | bot 以外の人の発言。ゲストと外部の組織の人も含む |

```sh
kurumi access set --agent work --conversation <チャンネルの id> --access user
kurumi access list
```

- `--agent` を省くと既定の Agent の `kurumi` に効く。`--access none` は設定を消して未許可に戻す。チャンネルの id は、Slack のチャンネルの詳細の一番下にある `C` か `G` で始まる値である。
- Host は受信のたびに DB の利用許可を読むので、変更は Host を再起動せずに次の発言から効く。
- 利用許可を下げると（`everyone` から `user`、または `none` へ）、Host は 1 秒ほどのうちに、その会話のその Agent で走っているターンを `/<agent> stop` と同じく止め、まだターンに渡していない発言のうち新しい許可では動かないものを取り消す。Session は終えないので、戻すと同じ文脈から続く。Host が止まっている間に下げた分は、次の起動で取り消す。
- **`everyone` は、その Agent の記憶、作業場所、資格情報をその会話のメンバーに見せてよい場合にだけ使う。** メンバーは Agent に頼んで、記憶と作業場所のファイルを読ませ、その Agent の資格情報で GitHub などを操作させられる。見せたくないものを持つ Agent には、別の Agent を作ってその会話に招く。
- DM の利用許可はいつも利用者のみで、`access list` に載せない。`D` で始まる DM の id は `access set` が受け付けない。
- 発言で動くかは、会話の型（次の節）と、その発言のメンションと、送り手の利用許可で決まる。DM ではすべての発言で動く。`threads` 型のチャンネルの本流では、その Agent の bot へのメンションを含む発言でだけ動く。メンションの無い発言と、許されない人の発言は、動かずに会話履歴に残すだけにし、`search_conversations` で引ける。
- スレッドは 1 つの会話で、本流とは別の Session を持つ。`threads` 型では、チャンネルの本流でメンションするか、DM の本流で発言すると、その発言の下のスレッドで新しい Session が答え、そのスレッドの中での発言は同じ Session で続く。利用許可は親の会話（部屋）に持ち、スレッドは親に従う。許可を下げると、親の会話とそのスレッドで走っているターンが止まる。
- 未許可の会話で bot がメンションされると（送ったのが利用者でもほかの人でも）、Host は最初のメンションを DB に残し、利用者と bot の DM に利用許可の依頼を出す。依頼には、元の会話の場所、投稿した人、本文と、Deny・Allow everyone・Allow only me のボタンがある。押せるのは利用者だけで、許すと Host が利用許可を書き、残していたメンションを流し直して、元の会話の元のスレッドで答える（Allow only me で、投稿した人が利用者でなければ答えず、本流の発言と同じく会話履歴に残すだけにする）。成功すると DM のボタンは結果の文に変わる。答えを書いた後に失敗すると、DM は決まった答えと「もう一度」のボタン 1 つに変わり、押すとその答えで続ける。待っている依頼がある会話では、新しいメンションで依頼を増やさない。Deny の後のメンションは新しい依頼になる。依頼は DB に残るので、Host を再起動しても有効で、DM に出せていない依頼は起動のたびに出し直す。CLI の `kurumi access set` でも決められる。
- bot が未許可のチャンネルに加わったときも、Host は同じ DM に利用許可の依頼を出す。依頼には、会話の場所と加えた人（Slack が付けなければ「不明」）が出て、答え方と押せる人はメンションの依頼と同じである。許可済みの会話と、答えを待つ依頼がある会話には出さず、Deny の後に入れ直すと新しい依頼になる。この依頼を待つ間に来た最初のメンションはその依頼に残し、許すと流し直す。加わった出来事だけを見るので、購読を足す前から bot がいる会話には依頼を出さない。
- 未許可の会話では、メンションの無い発言は保存しない。bot は自分からは会話を抜けない。
- `/<agent> stop`・`/<agent> new` は、利用許可によらず利用者だけが使える。
- Agent には発言ごとに、会話の種類（DM かチャンネルか）、名前、id と、送り手の名前、id、利用者かどうかを JSON で渡す。
- 利用許可を入れる前から Session を持っていた DM 以外の会話には、更新のマイグレーションで `user` が入る。

### 会話の型とスレッドへの参加

親の会話（部屋）ごとに Conversation Style（会話の型）を決める。値は次の 2 つで、DM もチャンネルも既定は `threads` である。`timeline` は `style set` で選んだ部屋だけに効く。

| 値 | 動き方 |
| --- | --- |
| `timeline`（流れ） | 本流もスレッドも、許された人のメンションの無い発言で動く。返事は発言した場所（本流かスレッド）へ出る |
| `threads`（スレッド） | 本流では、メンションを含む発言（DM ではすべての発言）で動き、その発言の下のスレッドで答える。本流のほかの発言は、動かずに会話履歴に残す。スレッドでは、Agent がメンションされるか発言して「加わった」後に限り、メンションの無い発言でも動く |

```sh
kurumi style set --agent work --conversation <チャンネルか DM の id> --style timeline
```

- `--agent` を省くと既定の Agent の `kurumi` に効く。設定していない部屋は `threads` で、チャンネルの利用許可は別に `access set` で入れる。`style set` は `D` で始まる DM の id も受け付け、DM の利用許可はいつも利用者のみである。
- Host は受信のたびに DB の型を読むので、変更は Host を再起動せずに次の発言から効く。型を変えても、それまでの会話、Session、会話履歴は消えない。
- `threads` 型のスレッドに加わるのは、そのスレッドの中でメンションされたときで、一度加わると加わったままである。`timeline` 型の部屋と DM では、すべてのスレッドに加わっている。許されない人のメンションでは加わらない。
- スレッドの中で初めてメンションされると、それより前のそのスレッドの発言（人の発言だけ。最初の 200 件まで）を 1 回だけ Slack から読み、会話履歴に残して、最初のターンで渡す。読めなかったときは、前の発言なしで答える。
- 許されない人（`user` の許可では利用者以外）の発言は、`timeline` 型と加わったスレッドでは、会話履歴に残すだけで Agent を起こさない。次に Agent を起こす発言と同じ入力で、`sender.allowed` を `false` にして渡す。走っているターンに、その発言だけを押し込むことはなく、利用許可を下げても `stop` でも取り消されない。DM では、利用者以外の発言を保存しない。
- 残した発言の数に上限は無い。人の多い `timeline` 型の部屋では、次に Agent を起こす発言の入力が長くなる。
- メンションの無い発言でも、送り手と会話の名前を Slack から引く。名前は Host が動く間だけ覚える。

### 予定の時刻にエージェントを起こす（Schedule）

Schedule（予定）は、決めた時刻に、届け先の会話でエージェントを起こす。会話の中でエージェントに頼むか、CLI で登録し、登録した時点から有効になる。時刻が来るたびに Kurumi は Occurrence（予定の回）を記録し、登録した人の依頼として届け先の会話に入れ、同じ Session の続きとして答えさせる。

```sh
kurumi schedule add --conversation <id> [--thread <ts>] --request '<依頼の文>' --summary '<利用者に見せる一行>' --cron '0 9 * * 1-5'
kurumi schedule add --conversation <id> --request '<依頼の文>' --summary '<利用者に見せる一行>' --at 2026-12-31T09:00:00+09:00
kurumi schedule add --conversation <id> --request '<依頼の文>' --summary '<利用者に見せる一行>' --every-weeks 2 --at 09:00 --anchor 2026-12-07 --weekdays mon
kurumi schedule list
kurumi schedule runs <id>                       # 回ごとの結果（起こした・遅れ・前の回が動いていた・利用許可・確認の結果）
kurumi schedule show <id>                       # 予定の Wake Check（Connection と本文と状態）と、回ごとの結果・確認の失敗の種類
kurumi schedule set <id> [--delivery here|new-post] [--request ...] [--summary ...] [--cron ... | --at ... | --every-days N ...] [--late-limit 分]
kurumi schedule pause|resume|remove <id>
kurumi schedule extend <id> [--days N]          # 利用者以外が登録した予定の期限を延ばす
kurumi schedule reset-check <id>                # Wake Check の状態を消し、走っている確認を止める
```

- 時刻の規則は 3 種類ある。1 回限り（`--at` に時差付きの日時）、cron の 5 欄（`--cron`。月末の `L`、最終金曜の `5#L`、第 2 火曜の `2#2` を読む）、起点からの N 日・N 週（`--every-days`・`--every-weeks` に `--at HH:MM` と `--anchor YYYY-MM-DD`、週なら `--weekdays`）。祝日を除く営業日と隔月は表せないので断る。最短の間隔は 1 分である。
- 時刻帯は、登録したときの Host の時刻帯を予定に写す。後で Host の時刻帯を変えても、今ある予定はずれない。
- Host を止めても予定は残る。止まっていた間に過ぎた回は、遅れの上限（繰り返しは 1 時間、1 回限りは 24 時間。`--late-limit` で変える）の中の最新の 1 回だけを流し、残りは遅れとして記録する。前の回がまだ答えていなければ、その回は流さずに記録する。
- 予定の要約（`--summary`、会話ではエージェントが `schedule_create` の `summary` に書く）は、登録で必須である。利用者に見せる一行で、予定のカードに依頼の文の代わりに出る。要約の無かった旧い予定には、移行で依頼の最初の行を縮めて入れた。
- 予定に触れたターンでは、エージェントの最後の返事に Schedule Card（予定のカード）が付いて 1 つの投稿になる。返事をしなかったターンと CLI の登録は、カードだけの投稿になる。カードは、要約、状態、時刻の規則の言葉（1 回きりは絶対の日時）を持ち、予定の番号と cron の式は出さない。予定の届け先の会話に出たカードは、今の届け方と、それを変えるボタンも持つ（DM と threads 型の部屋の本流、ほかの会話に出たカードには出ない）。返事の後に予定が変わると、書き直したカードに「この返事の後に変更されました」と添える。状態が変わる（変更・止める・再開・取り消し・動き終わる・期限切れ）たびに、その予定のカードを持つ投稿を全部書き直す。ボタンと `set` で届け方を変えても同じである。ボタンを押せるのは利用者だけである。
- 届け方は 2 つある。`here` は届け先の会話に続けて答える。`new-post` は依頼の文も途中経過も投稿せず、回ごとにエージェントの答えだけを親の会話の本流へ新しく投稿する。その投稿のスレッドへの返信は、同じ Session が受ける。`threads` 型のチャンネルの本流が届け先なら、いつも `new-post` で届ける。
- 予定の回のターンは承認依頼を出さない。承認が要る要求は断り、`allow` の Rule の要求だけを通す。Egress Policy は普通のターンと同じく効く。利用者の生の発言とは別のターンで答え、途中で届いた発言は次のターンで答える。スレッドでは作業中の表示から止められ、流れの型の本流では `kurumi conversation stop` で止める。`new-post` の回は、最初の投稿が出るまで表示を付ける発言が無いので、`kurumi agent stop` で止める。
- 予定の回のターンが同時に使える枠は、ターンの枠 3 つのうち既定で 2 つで、`kurumi set --occurrence-slots 1|2` で変える。1 つは利用者の生の発言のために残る。
- 会話で頼まれた予定の登録した人は、エージェントの申告ではなく、そのターンの発言の送り手から Host が決める。送り手が複数の人に混ざったターンと、予定の回のターンでは、予定を作れない。
- 全員に許した部屋では、利用者以外の人も予定を作れる。その予定には件数と期限の上限があり（既定は 1 人あたり有効な予定 3 件、期限 30 日。`kurumi agent set --schedule-limit N --schedule-days N` で Agent ごとに変える）、登録されると利用者の DM に知らせと止めるボタンが出る。回ごとにその時点の利用許可で判断するので、部屋を `user` に下げると次の回から流れない。期限が来ると予定を終え、利用者の DM に知らせる。予定を変える・止める・延ばすのは利用者だけで、登録した人は自分の予定を消すことだけができる。

#### 起こす前の確認（Wake Check）

エージェントは、会話で予定を登録するとき（`schedule_create` の `check`）、1 つの Connection に対する Wake Check（起こす前の確認）を添えられる。Wake Check は、予定の回ごとに、LLM を介さずに、その Connection の Connector Sandbox で Code Mode の本文として流れる。本文は `{ wake: false }` か `{ wake: true, note }`（どちらにも `state` を添えられる）だけを返し、それ以外（`return` の書き忘れを含む）は失敗になる。

- 使える Connection は、Connector の Route があるものだけである。MCP の Route と CLI の Route の Connection は、`no-connector` で失敗になる。本文の中の Action は 1 つずつ `await` する。並べて呼ぶと Connector Sandbox が捨てられ、`sandbox-failed` になる。
- 本文の中で `input.now`（その回の時刻）と `input.since`（確認が成功した直前の回の時刻。無ければ予定を登録した時刻）が読める。本文は小さな JSON の状態を 1 つ、回をまたいで持てる。`state`（JSON にして 4 KiB まで。超えると `bad-result` で失敗）を返すと、次の回に `input.state` で届く。返さなければ前の値のまま、`null` を返すと消え、値が無いうちの `input.state` は `null` である。失敗した回は値を変えないので、次の回は最後に成功した回の値を受け取る（`since` と同じ規則）。登録の前の試しが返した `state` は、最初の値になる。利用者は `kurumi schedule show` で値を見て、`kurumi schedule reset-check` で消せる。消すと、走っている確認の回は `stopped` になる（古い値から作った値で書き戻さないため）。
- 確認の要求は、予定の回のターンと同じく、予定の Agent の Assignment と Rule で判断され、承認は尋ねずに断られる。Rule が許せば書き込みも送る。確認は、1 つの回で多くても 1 回だけ流す。Host が確認の途中で落ちたら、始めていた回は流し直さず `interrupted` で失敗にする。
- 結果は、Host が見た事実を先に使う。Credential Gateway が断った・結果が分からない・上流が 5xx か 429 を返した場合は、本文が捕まえて `{ wake: false }` を返しても失敗にする。時間は全体で 30 秒、同時に流す確認は 2 つである。
- 失敗した回は起こさない。成功の後の最初の失敗に限り、届け先の会話に、何を起こせなかったか・理由・次に確かめる時刻の知らせが出る。詳しくは `kurumi schedule show <id>` の回の一覧で見る。
- 登録の前に、エージェントの道具が本文を 1 度試しに流す。試しは GET と HEAD だけを送り、最初の書き込みの手前で止めて「そこまで確かめた」として登録を通す。ほかの失敗は、種類（`threw` なら本文の投げた文の頭）を返して登録を断る。
- 登録した後に確認を変えられるのは、予定を消して作り直すときだけである。予定を変える・止める・消すと、走っている確認の回は `stopped` になり、起こさない。

### Egress Policy（外向き通信の絞り込み）

Connection を使わない外への通信（Agent が `curl` や `git` などで出す、Credential を付けない通信）を、Agent ごとの Egress Policy で絞る。値は次の 2 つである。

| 値 | 出られる宛先 |
| --- | --- |
| `restricted`（絞る） | その Agent の CLI の Route に載せた Connection の宛先（モデルの API と GitHub を含む）と、利用者が足したホストだけ |
| `open`（開ける） | どの公開ホストにも出られる。Connection を使わない外への通信を絞っていない |

```sh
kurumi egress set --agent work --policy open
kurumi egress allow --agent work --host files.example.com
kurumi egress disallow --agent work --host files.example.com
kurumi show
```

- `--agent` を省くと既定の Agent の `kurumi` に効く。`egress allow` のホストは名前だけで、port は見ない（`files.example.com` は、どの port にも出られる）。
- 新しい Agent は `restricted` で作る。この機能が入る前からある Agent は `open` のままで、`show` に `egress: open` と出る。
- Host は通信のたびに DB を読むので、変更は Host を再起動せずに次の要求から効く。すでに開いている復号しない通信（tunnel）は、閉じるか Turn が終わるまで続く。
- `open` でも、Host・LAN・内部の宛先（ループバック、リンクローカル、クラウドのメタデータ、Host が居る網）への通信は、いつも断る。
- **保証の外**:
  - 宛先の制限は、データの持ち出しを完全には防がない。許したホストへ秘密を送る、許した宛先のクエリや path に秘密を埋めることはできる。
  - モデルの提供元の側で動く機能（Web の取得、MCP への接続）を経る道は、Host から見えず、この制限の外にある。
  - Web 検索は絞らない。検索はモデルの API を通り、検索のクエリは提供元の検索に渡る。
- 絞った Agent でも、Claude Code のモデルの呼び出しと Web 検索は動く。テレメトリーなど、モデルの API のほかに開く通信は断られるが、Turn は完走する。

## 5. 常駐させる

本番の Host は LaunchAgent で動かす。

```sh
kurumi launch-agent install
```

`launch-agent install` は、`~/Library/LaunchAgents/dev.kurumi.host.<Kurumi Home の識別子>.plist` を書き、`plutil -lint` で確かめてから置き換える。続けて、登録済みのものを `launchctl bootout` で外し、`launchctl bootstrap` で登録し直す。

plist は次を起動する。

```sh
~/.local/share/kurumi/current/bun --no-env-file ~/.local/share/kurumi/current/apps/host/src/main.ts
```

- label の識別子は、`~/.kurumi/home.json` の `id` である。launchd の label は利用者に 1 つの名前空間なので、`KURUMI_USER_HOME` で隔てた確認の Host が本番の Host と同じ label にならないよう、識別子で分ける。
- plist は `current` を指すので、Release を替えても書き直す必要は無い。
- `RunAtLoad` と `KeepAlive` が付いているので、ログイン時に起動し、終了コードによらず起動し直す。
- 標準出力と標準エラーは `~/.kurumi/logs/host.log` に書く。
- 停止は launchd の既定（SIGTERM を送り、20 秒で SIGKILL）に任せる。SIGTERM と SIGINT では、Host は実行中のターンを閉じ、コンテナと中継を片付けて 0 で止まる。

外すときは次を流す。

```sh
kurumi launch-agent remove
```

`launch-agent` は Release の CLI から、`~/.kurumi` に対してだけ動く。worktree のコードから流すと拒み、`KURUMI_HOME` でほかの Kurumi Home を指していても拒む。plist は `KURUMI_HOME` を持たず、Host は `~/.kurumi` で起動するためである。

## 6. zsh の補完を入れる

`kurumi completion zsh` は、zsh の補完のスクリプトを出す。スクリプトは `kurumi __complete` を呼ぶだけで、候補は PATH の `kurumi`、つまり今の Release が返す。Release を更新しても、入れ直さなくてよい。

1. 補完のスクリプトを `fpath` の directory に書く。

   ```sh
   mkdir -p ~/.zsh/completions
   kurumi completion zsh > ~/.zsh/completions/_kurumi
   ```

2. `~/.zshrc` の `compinit` より前に、`fpath=(~/.zsh/completions $fpath)` を足す。
3. 新しいシェルを開く。

補完は、サブコマンド、旗、選べる値（`--from` の候補など）、Connection の名前を出す。新しい名前を付ける位置では候補を出さない。

## 更新する

```sh
kurumi update [--commit <rev>] [--now] [--rebuild-image]
```

入っている CLI からでも、clone の root からの `bun run kurumi update` でも、同じように流せる。更新は、利用者が端末から流すときにだけ起きる。

| 旗 | 働き |
| --- | --- |
| `--commit <rev>` | 入れる commit。既定は `origin/main`。`origin/main` に含まれない commit は拒む |
| `--now` | ターンの終わりを待たない。実行中のターンは Interrupted Turn（中断されたターン）になる |
| `--rebuild-image` | イメージを `docker build --pull --no-cache` で作り直し、土台のイメージの更新を取り込む |

新しい Release には、`kurumi update` を動かしている `bun` を写す。入っている CLI から流すと、今の Release の Bun の版を引き継ぐ。Bun の版を上げるときは、新しい `bun` で clone から `bun run kurumi update` を流す。

同じ commit で流し直しても、同じ状態になる。途中で止まったとき（端末を閉じた、プロセスが落ちた）は、同じコマンドを流し直す。流し直しは、前の実行が止めたままの Host も起動し直す。入れる部分は、ターンを待ち終えて（4）から 13 を終えるまで SIGINT・SIGHUP・SIGTERM で止まらず、最後まで進むか前の状態に戻す。それより前に Ctrl-C を押すと、何も変えずに止まる。`kurumi update` も、入れる部分が終わるまでこの 3 つで止まらず、その終了コードで終わる。

### 更新の手順の中身

更新は 2 つの部分に分かれる。最初の部分は、`kurumi update` を流した CLI が行う。

1. 元の clone で `git fetch origin main` を流し、`--commit` の値を commit に解決する。
2. `releases/<commit>` が無ければ作る。`git archive` で書き出し、`bun install --frozen-lockfile --production` を流し、`bun` を写し、`release.json` を書き、書き込み権限を外す。作り途中の directory は `.tmp-` で始まる名前に置き、失敗したら消す。
3. 新しい Release の CLI で、入れる部分（`kurumi __install <commit>`）を起動する。`kurumi update` は、その終了コードで終わる。

入れる部分は、次の順に進む。

1. 新しい Release の Host を空の Kurumi Home で起動し、終了コード 11 で止まることを確かめる。
2. `~/.kurumi/update.lock` を排他で取る。状態を変える CLI の操作が動いていれば、何も変えずに止まる。
3. launchd の外で前面に動いている Host があるとき、plist の無いまま launchd で動いている Host があるときは、何も変えずに止まる。最後の場合は、`kurumi launch-agent install` で plist を置くか、`launchctl bootout` で launchd から外してから流し直す。
4. Host が動いていれば、実行中のターンが無くなるまで待つ。2 秒ごとに見て、15 分で打ち切る。`--now` では待たない。
5. LaunchAgent で動いている Host を `launchctl bootout` で止める。`host.lock` が離れるまで、最大 30 秒待つ。
6. 保管と DB を backup する。
7. Agent Sandbox と Connector Sandbox のイメージを用意し、ID を `~/.kurumi/images/<commit>` と `~/.kurumi/images/<commit>.connector` に記録する。タグは Dockerfile かコンテキストの hash から作り、そのタグのイメージがあれば build しない。
8. 新しい Release のコードで DB にマイグレーションを当て、設定の置き場所の無い Agent に作る。前の版の `instructions.md` があれば、その中身を `config/CLAUDE.md` にする。`instructions.md` は、戻したときに前の Release が読めるよう消さずに残す。
9. wrapper を書き、`current` を新しい Release に切り替える。切り替える前の行き先は `previous` に残す。
10. `update.lock` を手放す。
11. 5 で plist があったら、`dev.kurumi.host.<Kurumi Home の識別子>` の plist を書き直して Host を登録する。`~/.kurumi/logs/host.log` に `"event":"connected"` が出るまで、最大 30 秒待つ。
12. 古い Release と古い backup を消す。

更新が起動し直す Host は、plist のある Host（`launch-agent install` を流したもの）である。戻すときも plist から登録し直すので、plist の無いまま launchd で動いている Host があれば、3 で止まる。5 で止まっていた Host も 11 で起動するので、前の実行が 5 の後で落ちても、流し直せば起動する。plist が無くても、DB にはマイグレーションが当たる。

### 失敗したとき

- 1 から 4 で止まると、何も変わらない。Ctrl-C で止めたときも同じである。ターンが 15 分で終わらなかったときは、後で流し直すか、`--now` を付ける。
- 5 から 9 で失敗すると、自動で前の状態に戻す。backup から DB と保管を書き戻し、止めた Host を plist から登録し直す。`current` は前の Release のままである。出力の `the state before the update is back` が戻ったことを示し、戻せなかったものは `could not undo:` の行に出る。
- 11 で Host が接続しないと、自動では戻さない。Host を `launchctl bootout` で止め、理由・ログの場所・直前の Release・backup の場所・手で戻す手順を出して、終了コード 1 で終わる。古い Release と backup は消さない。

手で前の Release に戻すときは、出力の値を使って次を流す。

> [!WARNING]
> 10 の後に CLI で書いた変更は、backup を書き戻すと失われる。

1. `launchctl bootout gui/$(id -u)/dev.kurumi.host.<Kurumi Home の識別子>` を流す。
2. backup に `connections.db` があれば、`~/.kurumi/connections.db-wal` と `-shm` を消して `~/.kurumi/connections.db` に写す（無ければ、更新が作った `~/.kurumi/connections.db` を消す）。鍵のファイルは Kurumi Home の外にあり、そのまま使える。
3. `~/.kurumi/kurumi.db-wal` と `kurumi.db-shm` を消し、backup の `kurumi.db` を `~/.kurumi/kurumi.db` に写す。
4. `ln -sfh "$(readlink ~/.local/share/kurumi/previous)" ~/.local/share/kurumi/current` を流す。
5. `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.kurumi.host.<Kurumi Home の識別子>.plist` を流す。

### backup と消すもの

backup は `~/.kurumi/backups/<UTC の時刻>-<直前の commit>-to-<commit>/` に置く。直前の Release は、`current` を切り替えたときに残した `previous` の行き先である。`current` がすでに入れる commit を指している流し直しでも、直前の Release は変わらない。直前の Release が無いときは、直前の commit の代わりに `none` と書く。中身は `connections.db`（`VACUUM INTO` で取った保管。保管がある場合）と `kurumi.db` である。保管の鍵のファイルは入れない（封をした値だけでは開けない）。更新が失敗して巻き戻すときは、保管も backup のものに戻す。Workspace、HOME、Session のファイル、私設 CA、ログは backup しない。

更新が最後まで通ったときだけ、次を消す。

- Release は、今のものと直前のものを残し、残りは新しい順に、合わせて 3 つになるまで残す。
- backup は、新しい順に 3 つと、今の Release か直前の Release へ入れる前のもの（名前の `-to-<commit>` がそのどちらか）をすべて残す。流し直しを重ねても、マイグレーションの前の backup は消えない。

イメージと `images/` の記録は消さない。

## 開発

開発の Kurumi Home は、worktree の中の `.kurumi` である。Kurumi Home を開く最初の CLI の操作で作られ、その worktree を所有者として記録する。worktree の識別子は、その worktree の git の置き場所の `kurumi-worktree` に置くので、`git worktree move` をしても変わらない。

- Connection は開発の Kurumi Home の保管に登録し直す。Slack は開発用の app を使う。
- 開発の Host は前面で動かす。`launch-agent` は worktree からは拒む。

  ```sh
  bun apps/host/src/main.ts
  ```

  ログは端末に出る。Ctrl-C で止まる。この入口は `--no-env-file` を付けないので、作業の directory の `.env` を読む。

- 開発の Host は、自分の worktree の Dockerfile の hash から作ったタグ `kurumi-agent:<sha256 の先頭 12 桁>` のイメージで動く。イメージが無いと終了コード 13 で止まる。次のコマンドで用意する。

  ```sh
  bun run kurumi image prepare
  ```

  そのタグのイメージがあれば build しない。出力はタグとイメージの ID である。`--rebuild` を付けると、`docker build --pull --no-cache` で作り直す。Dockerfile を変えると、タグは自動で変わる。

- CLI と Host は DB を開くとき、DB に当たったマイグレーションとコードのマイグレーションを、パッケージごとに名前と hash で照合する。合わなければ `the DB does not match this code` で止まり、未適用（`pending`）、コードが知らないもの（`unknown to this code`）、hash の違うもの（`changed since applied`）を出す。開発では、次のコマンドで当てる。

  ```sh
  bun run kurumi migrate
  ```

  `migrate` は、動いている Host があれば拒む。本番では拒み、`kurumi update` を示す。DB が無ければ、既定の Agent と一緒に作る。DB と一緒に、設定の置き場所の無い Agent に作る（更新の 8 と同じ）。

## 起動の順序

Host は次の順に確かめ、最初に落ちた確認の終了コードで止まる。

1. macOS であること（11）
2. Kurumi Home を開く。所有者の違い、`home.json` の不備、無いか空の置き場所は 11
3. DB があるか（11）
4. `host.lock`。ほかの Host が持っていれば 10。取れたら、本番は Release の commit、開発は `worktree` を書く
5. `update.lock` を共有で取れるか。更新が排他で持っていれば 10。Host はこのロックを持ち続けない
6. イメージ。本番は `images/<commit>` の記録が無ければ 13。開発は Dockerfile の hash のタグを使う
7. DB。マイグレーションの照合と外部キーの検査に落ちれば 11
8. Slack の利用者と、Channel の app を持つ Agent の設定と、Agent の設定の置き場所（11）
9. 私設 CA（16）、DB と保管を開く（保管の問題は 14）。値は 1 つも読まない。モデルと GitHub の値は要求ごとに、Slack の値は使うたびに保管から読む
10. 動かす Agent ごとに、Assignment と Channel の指す Connection が保管にあること（14）と、モデルの Connection の Assignment がちょうど 1 つ CLI の Route に載っていること（無ければ Agent の名前を出す、11）
11. Channel の app の Connection のアカウントから `~/.local/share/kurumi/locks/slack-<team_id>-<bot_id>.lock`。Slack の app が別の Host に使われていれば 15
12. Docker（12）、イメージ（13）、ゲートウェイ、中継（17）
13. app ごとに `auth.test` で bot の user id を取る。取れなければ 14
14. Runtime（掃除と復旧を含む）、app ごとの Slack の受信

ロックの fd は閉じずに Host が持ち続け、プロセスが終わればカーネルが手放す。`kill -9` の直後でも、同じ Kurumi Home の Host や同じ Slack の app をすぐに起こせる。

中継の名前とコンテナ・ネットワークの名札には、Kurumi Home の識別子を入れる。中継は `kurumi-relay-<識別子>`、名札は `kurumi.relay=<識別子>` と `kurumi.agent=<識別子>` である（`src/docker-names.ts` の `dockerNames`）。起動時の掃除は自分の名札の付いたものだけを消すので、本番と開発の Host はぶつからない。

## CLI と更新の排他

CLI のコマンドは、Kurumi Home への触り方で 3 つに分かれる。

| 種類 | コマンド | 更新との関係 |
| --- | --- | --- |
| 状態を変える | `connection add`・`replace`・`stop`・`resume`・`remove`・`discard-credentials`、`set`、`agent set`・`create`・`remove`、`slack config set`・`remove`、`slack create-app`・`update-app`、`migrate`、`launch-agent install`・`remove` | 操作の始めから終わりまで `update.lock` を共有で持つ |
| 読むだけ | `connection list`、`slack config show`、`show` | ロックを取らず、いつでも動く |
| Kurumi Home を開かない | `update`、`image prepare`、`completion zsh` | 関係しない |

- 更新の最中に状態を変える操作を流すと、`an update is running; try again when it has finished` で止まる。
- 状態を変える操作が動いている間に更新を流すと、更新は何も変えずに止まる。
- 読むだけの操作も、形の合わないものは読まない。`show` は DB のマイグレーションが合わなければ止まる。
- 本番の CLI は、同じ Kurumi Home で動いている Host の Release が自分と違えば、状態を変える操作を拒む。Host の Release は `host.lock` の中身で見る。開発では確かめない。

## 終了コード

Host の終了コードを次に示す。

| コード | 意味 |
| --- | --- |
| 10 | 更新が `update.lock` を排他で持っている。または、同じ Kurumi Home の別の Host が `host.lock` を持っている |
| 11 | macOS ではない。Kurumi Home を開けない（所有者が違う、`home.json` が不正、無いか空の置き場所）。DB が無い。DB のマイグレーションが合わない。Agent の設定が足りないか不正（Slack の app を割り当てた Agent が無い、Slack の利用者が無い、app を割り当てた Agent に git の名前かメール、モデルか GitHub の割り当てが無い）。app を割り当てた Agent の設定の置き場所が無い |
| 12 | Docker が動いていない |
| 13 | 本番で、今の Release のイメージの記録が無い。または、イメージが Docker に無い |
| 14 | Connection の保管が無い。保管があるのに鍵のファイルが無いか合わない。鍵の場所が Kurumi Home の内側にある。Assignment か Channel の指す Connection が保管に無い。Agent の名前を出す。bot のトークンで bot の user id を取れない |
| 15 | Channel の Slack の app を、別の Host が使っている。Connection の名前を出す |
| 16 | 私設 CA を用意できない |
| 17 | 中継を確認できない |

コードの表は `src/exit-codes.ts` の `exitCodes` にある。どの確認に落ちたかは、ログに `startup check failed: <確認の名前>: <理由>` の 1 行で出る。

CLI は、成功で 0、失敗で 1、使い方の誤りで 2 を返す。`kurumi update` は入れる部分の終了コードを返す。

## 置き場所

| 内容 | path |
| --- | --- |
| Release | `~/.local/share/kurumi/releases/<commit>/` |
| 今の Release | `~/.local/share/kurumi/current`（symlink） |
| 直前の Release | `~/.local/share/kurumi/previous`（symlink） |
| CLI の wrapper | `~/.local/bin/kurumi` |
| Slack の app のロック | `~/.local/share/kurumi/locks/slack-<team_id>-<bot_id>.lock` |
| LaunchAgent | `~/Library/LaunchAgents/dev.kurumi.host.<Kurumi Home の識別子>.plist` |
| 本番の Kurumi Home | `~/.kurumi/` |
| 開発の Kurumi Home | `<worktree>/.kurumi/` |
| 所有者と識別子 | `<Kurumi Home>/home.json` |
| 更新のロック | `<Kurumi Home>/update.lock` |
| Connection の保管 | `<Kurumi Home>/connections.db` |
| 保管の鍵 | `~/.local/share/kurumi/keys/<Kurumi Home の id>.key` |
| イメージの ID | `<Kurumi Home>/images/<commit>` |
| backup | `<Kurumi Home>/backups/<UTC の時刻>-<直前の commit>-to-<commit>/` |
| Host のロック | `<Kurumi Home>/host.lock` |
| DB | `<Kurumi Home>/kurumi.db` |
| 私設 CA | `<Kurumi Home>/ca/` |
| ログ | `<Kurumi Home>/logs/host.log` |
| Agent の設定の置き場所 | `<Kurumi Home>/agents/<agent>/config/` |
| Workspace | `<Kurumi Home>/agents/<agent>/work/` |
| Memory | `<Kurumi Home>/agents/<agent>/work/memory/`（目次は `MEMORY.md`） |
| HOME | `<Kurumi Home>/agents/<agent>/home/` |
| Session のファイル | `<Kurumi Home>/agents/<agent>/sessions/<id>/cfg` |

Workspace と HOME は Agent ごとに 1 つで、その Agent のすべての会話のターンが使う。Workspace はターンの作業ディレクトリになる。`cfg` だけが Session ごとで、`conversation reset` で新しくなる。

会話ごとだった `workspaces/<channel>/<conversation>/{work,home}` は、Host の起動で、Workspace と HOME の `conversations/<channel>/<conversation>/` へ移る。移す先が既にあれば、元の場所に残す。

## 本物での確認の手順

隔てた Kurumi Home・LaunchAgent で Release の導入と更新を確かめる手順は、[`src/real/README.md`](src/real/README.md) にある。

試験は偽の Slack で動くので、次は本番の環境でしか確かめられない。`kurumi-sandbox` のような検証用の非公開リポジトリを使う。

1. 資格情報の登録と一覧。`connection add --from` でモデル・GitHub・Slack の app を登録し、`connection list` に 3 つが `usable` で出ること。
2. 本番の Host の 1 往復。LaunchAgent で動く本番の Host に Slack の DM で文を送り、返事が届くこと。`host.log` に `startup check failed` が出ていないこと。
3. 開発の Host を並べて起動する。worktree の Kurumi Home に別の Slack の app を登録して Agent に割り当て、本番の Host を動かしたまま前面で起動する。開発の app に DM を送って、開発の Host だけが返事をし、本番のターンが消えないこと。
4. 同じ Slack の app を 2 つの Host に割り当てる。本番の app を worktree の Kurumi Home にも登録して Agent に割り当て、起動する。開発の Host が終了コード 15 で止まり、本番の Host が受信を続けること。
5. `kill -9` からの再起動。本番の Host の process を `kill -9` し、launchd が起動し直して、`host.log` に再び `"event":"connected"` が出ること。
6. 更新。`kurumi update` を流し、`connected` が出て終わり、本番の Host が DM に返事をすること。
