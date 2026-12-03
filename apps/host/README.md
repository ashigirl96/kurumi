# @kurumi/host

Kurumi の Host Application。Mac の上で常駐し、Slack から届いた文をエージェントに渡す。ここでは、入れ方・更新の仕方・運用の手順を書く。

1 つのホストは 1 つの Instance（インスタンス）として動く。本番も開発も同じ扱いで、別々の Instance なら同時にいくつも動かせる。用語は [`GLOSSARY.md`](../../GLOSSARY.md) にある。

## 本番と開発の分け方

本番の CLI と Host は、Release（リリース）から動く。Release は、main の 1 つの commit から作った、書き換えないコード・依存・Bun のひと組である。

- Release は `~/.local/share/kurumi/releases/<commit>/` に置く。中身は書き込み権限を外してある。
- symlink の `~/.local/share/kurumi/current` が、今の Release を指す。
- PATH に置く wrapper の `~/.local/bin/kurumi` は、`current` の中の `bun` で CLI を起動する。
- wrapper と LaunchAgent は `bun` に `--no-env-file` を付けるので、作業の directory の `.env` を読まない。

コードは、自分が動いている場所から Kurumi Home（Kurumi ホーム）を選ぶ。

| コードの場所 | 使う Kurumi Home |
| --- | --- |
| Release | `~/.kurumi` |
| worktree（本体の checkout を含む） | `<worktree>/.kurumi`（git は無視する） |

Kurumi Home は、作られたときに `home.json` に識別子と所有者を記録する。所有者は、Release の系統か、作った 1 つの worktree である。所有者の違うコードは、その Kurumi Home を開かずに止まる。

- `KURUMI_HOME` を設定すると、選んだ Kurumi Home の代わりにその directory を使う。空か、まだ無い directory なら、CLI は動いているコードの系統を所有者として新しい Kurumi Home を作る。
- worktree のコードは、`KURUMI_HOME` で `~/.kurumi` を指しても止まる。
- `kurumi update` は `KURUMI_HOME` を読まず、いつも `~/.kurumi` を更新する。`current`・wrapper・LaunchAgent は機械に 1 つずつしか無いためである。
- `home.json` が無く、空でない directory は、どのコードも開かない。例外は `kurumi update --adopt` だけである。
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
5. 新しいシェルで `kurumi instance list` を流し、何も出さずに終わることを確かめる。

`~/.kurumi` は、無いか空でなければならない。`home.json` の無いファイルがあると、更新は `has no owner record` で止まる。その場合は「[暫定の本番を Release に移す](#暫定の本番を-release-に移す)」の手順を使う。

## 2. 資格情報を登録する

モデルの API・GitHub・Slack の app の Credential は、どれも Connection（接続）に入れる。値は保管に封をして置き、台帳の JSON と OS の鍵束は使わない。

提供元での値の作成から、1Password の保管庫への格納、Connection への登録、取り消しまでの手順と script は、Skill の [`setup-kurumi`](../../.claude/skills/setup-kurumi/SKILL.md) にある。

### モデルの API と GitHub を Connection にする

Kurumi が同梱する候補（`anthropic` と `github`）から Connection を作る。利用者は、見せられた宛先と付け方を確かめるだけでよい。

```sh
kurumi connection add claude --from anthropic
kurumi connection add gh --from github
kurumi assignment add prod claude --agent kurumi --cli --allow
kurumi assignment add prod gh --agent kurumi --cli --allow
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
kurumi agent set prod --slack-app slack-prod
```

- 値は、app-level のトークン、bot のトークンの順に、端末では画面に出ない入力、端末でなければ標準入力の行で受ける。
- 登録と置き換えのとき、bot のトークンが `auth.test` を通ること、app-level のトークンで `apps.connections.open` が通る（受信の接続を開ける）ことを確かめ、答えた team と bot の組（`<team_id>-<bot_id>`）を Connection のアカウントとして残す。返された接続の URL には繋がない。どちらかが拒まれたら何も書かずに断る。
- 同じアカウントの 2 つ目の登録は断る。`connection replace` は、別のアカウントの値への置き換えを断る。
- `agent set --slack-app` は、Connection が `slack` の候補から作られたものであることを確かめる。1 つの app は 1 つの Agent にだけ割り当てられる。
- 同じ app を 2 つの Host が同時に使わない決まりは、Connection のアカウントから作るロック（`~/.local/share/kurumi/locks/slack-<team_id>-<bot_id>.lock`）で保つ。
- 値の置き換えと停止がいつ効くかは、Host を起こし直さずに、使う場面ごとに決まる。bot のトークンは、次の Slack API の呼び出し（返事、表示、名前の引き直し）から効く。app-level のトークンは、次の Socket Mode の繋ぎ直しから効く。動いている接続は、Slack が切るか途切れて繋ぎ直すまで、古い値のまま続く。すぐ効かせたいときは Host を起こし直す。`connection stop` も同じで、止めた後の API の呼び出しは失敗し、繋ぎ直しは `open-failed` で待ち続ける。

### 古い台帳から写す

`kurumi migrate`（本番は `kurumi update`）は、Instance の DB の古い割り当てを写す。モデルと GitHub は、同じ id の Assignment（Default Decision は、今の振る舞いを保つために `allow`）に、Slack の app は、同じ id を指す Agent の Channel にする。保管に同じ id の Connection が入るまでは、Host は起動時に、Agent の名前と台帳の名前を出して、`kurumi connection import` を案内して止まる。台帳は読むだけで、どの命令も書かない。

```sh
kurumi connection import
```

- 古い台帳（`credentials.json`）のモデル・GitHub・Slack の app を、同じ id・同じ名前の Connection にし、モデルと GitHub の Assignment に CLI の Route を足す。値は OS の鍵束から読まず、入力で受け直して提供元に確かめる（尋ねる順は台帳の順）。Slack の app は、答えた team と bot が台帳の記録と同じ app であることも確かめ、違えば断る。台帳には書かない。古い値は消えない。
- 何度流しても同じ結果になる。作るものが無ければ何も尋ねず `nothing to import` と出す。Assignment の Default Decision は上書きしない。
- 本番で流すのは利用者である。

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
- `connection remove <name>` は、保管の書き込みロックを持ったまま、全部の Instance の DB で Assignment を引き、使われていれば使い道を名指して断る。Instance の DB を 1 つでも開けなければ、消さない。
- 置き換え・停止・再開は、Host を起こし直さなくても、次の要求から効く。Credential Gateway は Connection を写して持たず、要求ごとに保管から読む。Slack の app の Connection が効く時は「Slack の app を Connection にする」に書いた。
- どの操作も、1 つの SQLite のトランザクションで終わる。途中で落ちても、流し直すと同じ結果になる。同時に流しても、どちらの書き込みも残る。

#### 鍵

封の鍵は 32 byte の乱数で、`~/.local/share/kurumi/keys/<Kurumi Home の id>.key`（`KURUMI_USER_HOME` に従う）に 0600 で置く。置き場の `keys/` は 0700 である。鍵の場所だけを変える設定は無い。

- 保管と鍵を作るのは、状態を変える命令（`connection add` など）、`kurumi migrate`、`kurumi update`、`instance create` だけである。Host と読み取りの命令は作らない。
- 保管があって鍵が無いか合わないとき、Host は終了コード 14 で起動を止め、状態を変える命令と読み取りの命令も止まる。新しい鍵は作らない。出る案内の抜け道は 2 つである。
  1. 鍵のファイルを元の場所に戻す。
  2. `kurumi connection discard-credentials --yes` を流す。古い鍵なしで動き、新しい鍵を作り、保管の値を全部捨てる。値を持っていた Connection は `reconnect` になる。名前・宛先・Assignment・Rule は残るので、`kurumi connection replace <name>` で値だけを入れ直す。Host は起動時に読んだ鍵を持ち続けるので、動いている Instance が 1 つでもあれば（全部の Instance の `host.lock` が取れなければ）、その名前を出して断る。Host を止めてから流し、終わってから起こす。途中で落ちたら、もう一度流すと収束する。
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
kurumi rule add dev mail --decision allow --rpc tools/call --tool read_channel
```

- 認可とトークンの要求に `resource=<MCP の URL>`（RFC 8707）を付け、別の resource を名乗るメタデータのサーバーは断る。この値を断るサーバーには、`--client` と一緒に `--no-resource` を付ける。
- 確かめた道具の定義は sha256 で固定する。後で定義が変わった道具は、Rule が許していても、確かめ直すまで承認に回る。広く許した Connection（Default Decision が `allow`）では通し、変わったことを記録して DM を 1 回送る。`initialize` と `tools/list` は、Rule か Default Decision の `deny` が止めない限り通る。Agent は道具を Action として `describe` で見つけ（出力の定義を含む）、ほかの Action と同じく呼ぶ。
- Slack の公式 MCP は動的な登録を受けない。workspace の内部に Slack の app を作り、道具が要る利用者の scope（例 `search:read.public`・`channels:history`・`chat:write`）を付け、MCP サーバーの設定を有効にし、戻り先 `http://127.0.0.1:<port>/callback` を足し、PKCE は無効のままにする（有効にすると app は公開クライアントになり、戻せない）。app は Kurumi Home ごとに作る。Slack は同じ利用者と同じ app に同じトークンを渡すので、開発と本番の Host が 1 つの app を共にすると 1 本のトークンを共にし、片方で取り消すともう片方も止まる。

```sh
kurumi oauth-client add slack-mcp --client-id <id> \
  --authorization-endpoint https://slack.com/oauth/v2_user/authorize \
  --token-endpoint https://slack.com/api/oauth.v2.user.access          # Client の秘密を尋ねる
kurumi connection connect slack --mcp https://mcp.slack.com/mcp --client slack-mcp \
  --scope 'search:read.public channels:history chat:write' --port <port>
```

## 3. Slack の app を作る

Slack の app は Agent ごとに作る。1 つの app は 1 つの Agent にだけ属し、app を持たない Agent は Slack の会話を持たない。

```sh
kurumi slack create-app --agent kurumi --name "Kurumi"
```

Slack の作成の画面が、その Agent の設定を埋めた状態でブラウザに開く。開く URL は標準出力にも出る。`--agent` を省くと既定の Agent の `kurumi`、`--name`（app の表示名）を省くと Agent の名前になる。設定の中身は `src/slack-app.ts` の `slackManifest` にある。

- Socket Mode と、App Home の Messages Tab を使う。Interactivity も有効にする（承認依頼のボタンの操作を受けるため）。すでに作った app には、manifest を直して適用しない限り効かない。
- イベントは `message.im`、`message.channels`、`message.groups`（非公開チャンネル）を購読する。
- Slack にスラッシュコマンドは無い。停止とやり直しは管理の CLI で行う。`kurumi conversation stop <instance> --conversation <部屋> [--thread <ts>]` は、その会話 1 つのターンと待ちの受信を止める。`kurumi agent stop <instance>` は Agent のすべての会話のターンを止める。`kurumi conversation reset <instance> --conversation <部屋> [--thread <ts>]` は、その会話の Session だけを新しくし、スレッドの Session には触れない（`--agent` を省くと `kurumi`）。CLI は要求の行を DB に書き、動いている Host が 1 秒以内に読んで実行する。Host が止まっていれば、次の起動で実行する。
- bot の権限は `chat:write`、`im:history`、`im:read`、`channels:history`、`groups:history`、`channels:read`、`groups:read`、`users:read`、`commands` だけである。`*:read` の 3 つは、Agent に伝える会話と送り手の名前を引くために使う。名前を引けないと、名前の代わりに id を伝える。`channels:join` と `channels:manage` は与えないので、bot は自分からチャンネルに入らない。bot を会話に入れるのは Slack の招待（`/invite @<app>`）で、外すのも Slack の操作である。

1. 画面の内容を確かめて app を作り、`Install to Workspace` で導入する。
2. `OAuth & Permissions` の `Bot User OAuth Token`（`xoxb-`）を控える。
3. `Basic Information` の `App-Level Tokens` で、`connections:write` の権限を付けたトークン（`xapp-`）を発行して控える。
4. 2 つの値を、`slack-app` の Connection として登録する（上の「Slack の app を Connection にする」）。

   ```sh
   kurumi connection add slack-prod --from slack-app
   ```

Slack の Free プランで作れる app は 10 個までである。開発用の app は 1 つ作って使い回し、同時に動かす Instance の Agent に 1 つずつ割り当てる。

同じ app に Socket Mode の接続が 2 つあると、Slack は届いたメッセージを振り分けるので、本番が受けるはずのメッセージが別の Instance に消える。そのため、Host は app ごとのロックを `~/.local/share/kurumi/locks/` に取る。この置き場所はどの Kurumi Home からも同じなので、本番と開発をまたいでも、同じ app を割り当てた 2 つ目の Instance は終了コード 15 で止まる。

## 4. Instance を作る

Instance の名前は、小文字・数字・単一のハイフンで書く（例 `prod`、`dev`）。

```sh
kurumi instance create prod
kurumi agent set prod \
	--model <モデル名> \
	--git-name Kurumi --git-email <コミットに使うメールアドレス> \
	--slack-app slack-prod
kurumi assignment add prod claude --cli --allow
kurumi assignment add prod gh --cli --allow
kurumi instance set prod --slack-user <Slack の利用者の id>
kurumi instance show prod
```

別の Agent を足すときは、`--agent <name>` を付けて同じように設定する。Agent の名前は Instance と同じ規則で書き、Slack のコマンドの名前（`/<name>`）にもなる。

```sh
kurumi slack create-app --agent work --name "Kurumi Work"
kurumi connection add slack-work --from slack-app
kurumi agent set prod --agent work \
	--git-name Kurumi --git-email <コミットに使うメールアドレス> \
	--slack-app slack-work
kurumi assignment add prod claude --agent work --cli --allow
kurumi assignment add prod gh --agent work --cli --allow
```

- `instance create` は、`~/.kurumi/instances/prod/` に DB・私設 CA の置き場所・ログの置き場所と、既定の Agent（エージェント）`kurumi` の置き場所を作り、DB にマイグレーションを当てる。`--from <instance>` を付けると、別の Instance の Agent の設定・割り当て・設定の置き場所（`config/`）を写す。Egress Policy は写さず、写した Agent は絞る。Slack の app の割り当て・Slack の利用者・Workspace（作業場所）・HOME・Session（セッション）は写さない。
- `agent set` は、`--agent` を省くと既定の Agent の `kurumi` を変える。無い Agent の名前を渡すと、その Agent と、空の設定の置き場所を作る。
- 1 つの Slack の app は、1 つの Agent にだけ割り当てられる。ほかの Agent が持つ app を割り当てようとすると拒む。
- Slack の利用者の id（`instance set --slack-user`）は Instance に 1 つで、すべての Agent に共通である。どの会話で誰の発言に応答するかは、次の利用許可で決める。
- Agent の指示・スキル・サブエージェントは、設定の置き場所 `instances/prod/agents/<agent>/config/` に Claude Code の標準の形で置く。

  | 内容 | path（`config/` から） | 読まれ方 |
  | --- | --- | --- |
  | 指示 | `CLAUDE.md` | 追加のディレクトリの `CLAUDE.md` として読まれる |
  | スキル | `skills/<名前>/SKILL.md` | `agent:<名前>` として読まれる |
  | サブエージェント | `agents/<名前>.md` | `agent:<名前>` として読まれる |
  | プラグインの宣言 | `.claude-plugin/plugin.json` | `instance create` が `name` を `agent` にして置く。名前空間を決めるので書き換えない |

  コンテナには `/agent-config` に読み取り専用でマウントするので、エージェントは書き換えられない。`CLAUDE.md` とスキルの変更は次のターンから効き、サブエージェントの説明の書き換えは圧縮か次の Session から効く。作業場所、HOME、Session ごとの `cfg` に置いた `CLAUDE.md`、スキル、フック、設定は読まない。Claude Code の Auto Memory は止めてある。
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
- `instance list` は Instance の名前と `running`・`stopped` を出す。`instance remove <name>` は、止まっている Instance の置き場所を消す。

### 会話で動かす（利用許可）

Agent が会話で動いてよいかと、誰の発言で動くかを、Agent と会話の組ごとに Access（利用許可）として決める。値は次の 3 つで、設定していない組は未許可である。

| 値 | 動く発言 |
| --- | --- |
| `none`（未許可） | どの発言でも動かない |
| `user`（利用者のみ） | `instance set --slack-user` の利用者の発言だけ |
| `everyone`（全員） | bot 以外の人の発言。ゲストと外部の組織の人も含む |

```sh
kurumi access set prod --agent work --conversation <チャンネルの id> --access user
kurumi access list prod
```

- `--agent` を省くと既定の Agent の `kurumi` に効く。`--access none` は設定を消して未許可に戻す。チャンネルの id は、Slack のチャンネルの詳細の一番下にある `C` か `G` で始まる値である。
- Host は受信のたびに DB の利用許可を読むので、変更は Host を再起動せずに次の発言から効く。
- 利用許可を下げると（`everyone` から `user`、または `none` へ）、Host は 1 秒ほどのうちに、その会話のその Agent で走っているターンを `/<agent> stop` と同じく止め、まだターンに渡していない発言のうち新しい許可では動かないものを取り消す。Session は終えないので、戻すと同じ文脈から続く。Host が止まっている間に下げた分は、次の起動で取り消す。
- **`everyone` は、その Agent の記憶、作業場所、資格情報をその会話のメンバーに見せてよい場合にだけ使う。** メンバーは Agent に頼んで、記憶と作業場所のファイルを読ませ、その Agent の資格情報で GitHub などを操作させられる。見せたくないものを持つ Agent には、別の Agent を作ってその会話に招く。
- DM の利用許可はいつも利用者のみで、`access list` に載せない。`D` で始まる DM の id は `access set` が受け付けない。
- 発言で動くかは、会話の型（次の節）と、その発言のメンションと、送り手の利用許可で決まる。DM ではすべての発言で動く。`threads` 型のチャンネルの本流では、その Agent の bot へのメンションを含む発言でだけ動く。メンションの無い発言と、許されない人の発言は、動かずに会話履歴に残すだけにし、`search_conversations` で引ける。
- スレッドは 1 つの会話で、本流とは別の Session を持つ。チャンネルの本流でメンションすると、その発言の下のスレッドで新しい Session が答え、そのスレッドの中でのメンションは同じ Session で続く。DM のスレッドへの返信も、そのスレッドの Session で答える。利用許可は親の会話（部屋）に持ち、スレッドは親に従う。許可を下げると、親の会話とそのスレッドで走っているターンが止まる。
- 未許可の会話で利用者が bot にメンションすると、この設定の仕方を、利用者にだけ見える文で返す。ほかの人のメンションは黙って捨てる。未許可の会話では、メンションの無い発言も保存しない。bot は自分からは会話を抜けない。
- `/<agent> stop`・`/<agent> new` は、利用許可によらず利用者だけが使える。
- Agent には発言ごとに、会話の種類（DM かチャンネルか）、名前、id と、送り手の名前、id、利用者かどうかを JSON で渡す。
- 利用許可を入れる前から Session を持っていた DM 以外の会話には、更新のマイグレーションで `user` が入る。

### 会話の型とスレッドへの参加

親の会話（部屋）ごとに Conversation Style（会話の型）を決める。値は次の 2 つで、チャンネルの既定は `threads` である。DM はいつも `timeline` で、変えられない。

| 値 | 動き方 |
| --- | --- |
| `timeline`（流れ） | DM と同じく、本流もスレッドも、許された人のメンションの無い発言で動く。返事は発言した場所（本流かスレッド）へ出る |
| `threads`（スレッド） | 本流では、メンションを含む発言でだけ動き、その発言の下のスレッドで答える。本流のほかの発言は、動かずに会話履歴に残す。スレッドでは、Agent がメンションされるか発言して「加わった」後に限り、メンションの無い発言でも動く |

```sh
kurumi style set prod --agent work --conversation <チャンネルの id> --style timeline
```

- `--agent` を省くと既定の Agent の `kurumi` に効く。設定していないチャンネルは `threads` で、利用許可は別に `access set` で入れる。`D` で始まる DM の id は受け付けない。
- Host は受信のたびに DB の型を読むので、変更は Host を再起動せずに次の発言から効く。型を変えても、それまでの会話、Session、会話履歴は消えない。
- `threads` 型のスレッドに加わるのは、そのスレッドの中でメンションされたときで、一度加わると加わったままである。`timeline` 型の部屋と DM では、すべてのスレッドに加わっている。許されない人のメンションでは加わらない。
- スレッドの中で初めてメンションされると、それより前のそのスレッドの発言（人の発言だけ。最初の 200 件まで）を 1 回だけ Slack から読み、会話履歴に残して、最初のターンで渡す。読めなかったときは、前の発言なしで答える。
- 許されない人（`user` の許可では利用者以外）の発言は、`timeline` 型と加わったスレッドでは、会話履歴に残すだけで Agent を起こさない。次に Agent を起こす発言と同じ入力で、`sender.allowed` を `false` にして渡す。走っているターンに、その発言だけを押し込むことはなく、利用許可を下げても `stop` でも取り消されない。DM では、利用者以外の発言を保存しない。
- 残した発言の数に上限は無い。人の多い `timeline` 型の部屋では、次に Agent を起こす発言の入力が長くなる。
- メンションの無い発言でも、送り手と会話の名前を Slack から引く。名前は Host が動く間だけ覚える。

### Egress Policy（外向き通信の絞り込み）

Connection を使わない外への通信（Agent が `curl` や `git` などで出す、Credential を付けない通信）を、Agent ごとの Egress Policy で絞る。値は次の 2 つである。

| 値 | 出られる宛先 |
| --- | --- |
| `restricted`（絞る） | その Agent の CLI の Route に載せた Connection の宛先（モデルの API と GitHub を含む）と、利用者が足したホストだけ |
| `open`（開ける） | どの公開ホストにも出られる。Connection を使わない外への通信を絞っていない |

```sh
kurumi egress set prod --agent work --policy open
kurumi egress allow prod --agent work --host files.example.com
kurumi egress disallow prod --agent work --host files.example.com
kurumi instance show prod
```

- `--agent` を省くと既定の Agent の `kurumi` に効く。`egress allow` のホストは名前だけで、port は見ない（`files.example.com` は、どの port にも出られる）。
- 新しい Agent は `restricted` で作る。この機能が入る前からある Agent は `open` のままで、`instance show` に `egress: open` と出る。`instance create --from` は Egress Policy と足したホストを写さず、写した Agent も `restricted` になる。
- Host は通信のたびに DB を読むので、変更は Host を再起動せずに次の要求から効く。すでに開いている復号しない通信（tunnel）は、閉じるか Turn が終わるまで続く。
- `open` でも、Host・LAN・内部の宛先（ループバック、リンクローカル、クラウドのメタデータ、Host が居る網）への通信は、いつも断る。
- **保証の外**:
  - 宛先の制限は、データの持ち出しを完全には防がない。許したホストへ秘密を送る、許した宛先のクエリや path に秘密を埋めることはできる。
  - モデルの提供元の側で動く機能（Web の取得、MCP への接続）を経る道は、Host から見えず、この制限の外にある。
  - Web 検索は絞らない。検索はモデルの API を通り、検索のクエリは提供元の検索に渡る。
- 絞った Agent でも、Claude Code のモデルの呼び出しと Web 検索は動く。テレメトリーなど、モデルの API のほかに開く通信は断られるが、Turn は完走する。

## 5. 常駐させる

本番の Instance は LaunchAgent で動かす。

```sh
kurumi launch-agent install prod
```

`launch-agent install` は、`~/Library/LaunchAgents/dev.kurumi.host.prod.plist` を書き、`plutil -lint` で確かめてから置き換える。続けて、登録済みのものを `launchctl bootout` で外し、`launchctl bootstrap` で登録し直す。

plist は次を起動する。

```sh
~/.local/share/kurumi/current/bun --no-env-file ~/.local/share/kurumi/current/apps/host/src/main.ts --instance prod
```

- plist は `current` を指すので、Release を替えても書き直す必要は無い。
- `RunAtLoad` と `KeepAlive` が付いているので、ログイン時に起動し、終了コードによらず起動し直す。
- 標準出力と標準エラーは `~/.kurumi/instances/prod/logs/host.log` に書く。
- 停止は launchd の既定（SIGTERM を送り、20 秒で SIGKILL）に任せる。SIGTERM と SIGINT では、Host は実行中のターンを閉じ、コンテナと中継を片付けて 0 で止まる。

外すときは次を流す。

```sh
kurumi launch-agent remove prod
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

補完は、サブコマンド、旗、選べる値（`--from` の候補など）、Instance の名前、Connection の名前を出す。新しい名前を付ける位置では候補を出さない。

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
| `--adopt` | 暫定の本番を Release に移すときにだけ使う |

新しい Release には、`kurumi update` を動かしている `bun` を写す。入っている CLI から流すと、今の Release の Bun の版を引き継ぐ。Bun の版を上げるときは、新しい `bun` で clone から `bun run kurumi update` を流す。

同じ commit で流し直しても、同じ状態になる。途中で止まったとき（端末を閉じた、プロセスが落ちた）は、同じコマンドを流し直す。流し直しは、前の実行が止めたままの Host も起動し直す。入れる部分は、ターンを待ち終えて（4）から 12 を終えるまで SIGINT・SIGHUP・SIGTERM で止まらず、最後まで進むか前の状態に戻す。それより前に Ctrl-C を押すと、何も変えずに止まる。`kurumi update` も、入れる部分が終わるまでこの 3 つで止まらず、その終了コードで終わる。

### 更新の手順の中身

更新は 2 つの部分に分かれる。最初の部分は、`kurumi update` を流した CLI が行う。

1. 元の clone で `git fetch origin main` を流し、`--commit` の値を commit に解決する。
2. `releases/<commit>` が無ければ作る。`git archive` で書き出し、`bun install --frozen-lockfile --production` を流し、`bun` を写し、`release.json` を書き、書き込み権限を外す。作り途中の directory は `.tmp-` で始まる名前に置き、失敗したら消す。
3. 新しい Release の CLI で、入れる部分（`kurumi __install <commit>`）を起動する。`kurumi update` は、その終了コードで終わる。

入れる部分は、次の順に進む。

1. 新しい Release の Host を、空の Kurumi Home と存在しない Instance で起動し、終了コード 11 で止まることを確かめる。
2. `~/.kurumi/update.lock` を排他で取る。状態を変える CLI の操作が動いていれば、何も変えずに止まる。
3. launchd の外で前面に動いている Host か、plist の無いまま launchd で動いている Host があれば、何も変えずに止まる。後者は、`kurumi launch-agent install <instance>` で plist を置くか、`launchctl bootout` で launchd から外してから流し直す。
4. Host が動いている Instance で、実行中のターンが無くなるまで待つ。2 秒ごとに見て、15 分で打ち切る。`--now` では待たない。
5. LaunchAgent で動いている Host を `launchctl bootout` で止める。`host.lock` が離れるまで、最大 30 秒待つ。
6. 保管とすべての Instance の DB を backup する。
7. エージェントのイメージを用意し、ID を `~/.kurumi/images/<commit>` に記録する。タグは Dockerfile の hash から作り、そのタグのイメージがあれば build しない。
8. 新しい Release のコードで、すべての Instance の DB にマイグレーションを当て、設定の置き場所の無い Agent に作る。前の版の `instructions.md` があれば、その中身を `config/CLAUDE.md` にする。`instructions.md` は、戻したときに前の Release が読めるよう消さずに残す。
9. wrapper を書き、`current` を新しい Release に切り替える。切り替える前の行き先は `previous` に残す。
10. `update.lock` を手放す。
11. plist のある Instance ごとに、plist を書き直して Host を登録する。各 Host の `host.log` に `"event":"connected"` が出るまで、最大 30 秒待つ。
12. 古い Release と古い backup を消す。

更新が扱う Host は、plist のある Instance（`launch-agent install` を流したもの）である。戻すときも plist から登録し直すので、plist の無いまま launchd で動いている Host があれば、3 で止まる。5 で止まっていた Host も 11 で起動するので、前の実行が 5 の後で落ちても、流し直せば起動する。plist の無い Instance も、DB にはマイグレーションが当たる。

### 失敗したとき

- 1 から 4 で止まると、何も変わらない。Ctrl-C で止めたときも同じである。ターンが 15 分で終わらなかったときは、後で流し直すか、`--now` を付ける。
- 5 から 9 で失敗すると、自動で前の状態に戻す。backup から DB と保管を書き戻し、plist のある Instance の Host を登録し直す。`current` は前の Release のままである。出力の `the state before the update is back` が戻ったことを示し、戻せなかったものは `could not undo:` の行に出る。
- 11 で接続しない Host があると、自動では戻さない。接続しなかった Host を `launchctl bootout` で止め、Instance の名前・理由・ログの場所・直前の Release・backup の場所・手で戻す手順を出して、終了コード 1 で終わる。接続した Host はそのまま動く。古い Release と backup は消さない。

手で前の Release に戻すときは、出力の値を使って次を流す。

> [!WARNING]
> 10 の後に CLI で書いた変更は、backup を書き戻すと失われる。

1. 止めた Instance ごとに、`launchctl bootout gui/$(id -u)/dev.kurumi.host.<instance>` を流す。
2. backup に `connections.db` があれば、`~/.kurumi/connections.db-wal` と `-shm` を消して `~/.kurumi/connections.db` に写す（無ければ、更新が作った `~/.kurumi/connections.db` を消す）。鍵のファイルは Kurumi Home の外にあり、そのまま使える。
3. Instance ごとに、`~/.kurumi/instances/<instance>/kurumi.db-wal` と `kurumi.db-shm` を消し、backup の `instances/<instance>/kurumi.db` を `~/.kurumi/instances/<instance>/kurumi.db` に写す。
4. `ln -sfh "$(readlink ~/.local/share/kurumi/previous)" ~/.local/share/kurumi/current` を流す。
5. 止めた Instance ごとに、`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.kurumi.host.<instance>.plist` を流す。

### backup と消すもの

backup は `~/.kurumi/backups/<UTC の時刻>-<直前の commit>-to-<commit>/` に置く。直前の Release は、`current` を切り替えたときに残した `previous` の行き先である。`current` がすでに入れる commit を指している流し直しでも、直前の Release は変わらない。直前の Release が無いときは、直前の commit の代わりに `none` と書く。中身は `connections.db`（`VACUUM INTO` で取った保管。保管がある場合）、`instances/<instance>/kurumi.db` である。保管の鍵のファイルは入れない（封をした値だけでは開けない）。更新が失敗して巻き戻すときは、保管も backup のものに戻す。Workspace、HOME、Session のファイル、私設 CA、ログは backup しない。

更新が最後まで通ったときだけ、次を消す。

- Release は、今のものと直前のものを残し、残りは新しい順に、合わせて 3 つになるまで残す。
- backup は、新しい順に 3 つと、今の Release か直前の Release へ入れる前のもの（名前の `-to-<commit>` がそのどちらか）をすべて残す。流し直しを重ねても、マイグレーションの前の backup は消えない。

イメージと `images/` の記録は消さない。

## 暫定の本番を Release に移す

暫定の本番は、d3bfe9c に固定した detached worktree `~/.local/share/kurumi-interim` から、LaunchAgent `dev.kurumi.host.prod` で動いている。使っている `~/.kurumi` には `home.json` が無い。次の手順で Release に移す。手順は利用者が端末から流す。

1. main の checkout で `git pull` と `bun install` を流す。
2. 同じ checkout の root で、次を流す。

   ```sh
   bun run kurumi update --adopt
   ```

3. 出力の終わりに `connected prod` が出ることを確かめる。`~/.kurumi/instances/prod/logs/host.log` に `"event":"connected"` が出ていることも確かめる。
4. Slack の DM に文を送り、返事が届くことを確かめる。
5. 暫定の worktree を消す。

   ```sh
   git worktree remove ~/.local/share/kurumi-interim
   ```

6. 「[1. 新しい Mac に入れる](#1-新しい-mac-に入れる)」の 4 と、「[6. zsh の補完を入れる](#6-zsh-の補完を入れる)」を行う。

`--adopt` は、更新の手順に次を足す。

- `home.json` の無い `~/.kurumi` に、Release の系統を所有者として記録する。5 から 9 で失敗して戻すときは、この記録も消す。
- `update.lock` を手放した後、旧い名前の Docker の資源を消す。対象は、中継のコンテナ `kurumi-relay-<instance>` と、名札 `kurumi.agent=<instance>`・`kurumi.relay=<instance>` の付いたコンテナとネットワークである。消せなかったものは `left behind:` の行に出し、更新は止めない。

`prod` の plist は、11 で `current` を指す形に書き直る。`--adopt` は何度流しても同じ状態になるので、途中で止まったときは同じコマンドを流し直す。暫定の本番が使った `kurumi-agent:sdk-0.3.332-r2` のイメージは、Release からは使わない。

## 開発

開発の Kurumi Home は、worktree の中の `.kurumi` である。Kurumi Home を開く最初の CLI の操作で作られ、その worktree を所有者として記録する。worktree の識別子は、その worktree の git の置き場所の `kurumi-worktree` に置くので、`git worktree move` をしても変わらない。

- Connection は開発の Kurumi Home の保管に登録し直す。Slack は開発用の app を使う。
- 開発の Instance は前面で動かす。`launch-agent` は worktree からは拒む。

  ```sh
  bun apps/host/src/main.ts --instance dev
  ```

  ログは端末に出る。Ctrl-C で止まる。この入口は `--no-env-file` を付けないので、作業の directory の `.env` を読む。

- 開発の Host は、自分の worktree の Dockerfile の hash から作ったタグ `kurumi-agent:<sha256 の先頭 12 桁>` のイメージで動く。イメージが無いと終了コード 13 で止まる。次のコマンドで用意する。

  ```sh
  bun run kurumi image prepare
  ```

  そのタグのイメージがあれば build しない。出力はタグとイメージの ID である。`--rebuild` を付けると、`docker build --pull --no-cache` で作り直す。Dockerfile を変えると、タグは自動で変わる。

- CLI と Host は DB を開くとき、DB に当たったマイグレーションとコードのマイグレーションを、パッケージごとに名前と hash で照合する。合わなければ `the instance DB does not match this code` で止まり、未適用（`pending`）、コードが知らないもの（`unknown to this code`）、hash の違うもの（`changed since applied`）を出す。開発では、次のコマンドですべての Instance に当てる。

  ```sh
  bun run kurumi migrate
  ```

  `migrate` は、動いている Host があれば拒む。本番では拒み、`kurumi update` を示す。DB と一緒に、設定の置き場所の無い Agent に作る（更新の 8 と同じ）。

## 起動の順序

Host は次の順に確かめ、最初に落ちた確認の終了コードで止まる。

1. macOS であることと、Instance の名前の規則（11）
2. Kurumi Home を開く。所有者の違い、`home.json` の不備、無いか空の置き場所は 11
3. `update.lock` を共有で取れるか。更新が排他で持っていれば 10。Host はこのロックを持ち続けない
4. Instance の置き場所があるか（11）
5. イメージ。本番は `images/<commit>` の記録が無ければ 13。開発は Dockerfile の hash のタグを使う
6. `instances/<instance>/host.lock`。ほかのホストが持っていれば 10。取れたら、本番は Release の commit、開発は `worktree` を書く
7. Instance の DB。マイグレーションの照合と外部キーの検査に落ちれば 11
8. Instance と、Channel の app を持つ Agent の設定と、Agent の設定の置き場所（11）
9. 私設 CA（16）、Instance の DB と保管を開く（保管の問題は 14）。値は 1 つも読まない。モデルと GitHub の値は要求ごとに、Slack の値は使うたびに保管から読む
10. 動かす Agent ごとに、Assignment と Channel の指す Connection が保管にあること（無い id が古い台帳にあれば `kurumi connection import` を案内する、14）と、モデルの Connection の Assignment がちょうど 1 つ CLI の Route に載っていること（無ければ Agent の名前を出す、11）
11. Channel の app の Connection のアカウントから `~/.local/share/kurumi/locks/slack-<team_id>-<bot_id>.lock`。Slack の app が別の Instance に使われていれば 15
12. Docker（12）、イメージ（13）、ゲートウェイ、中継（17）
13. app ごとに `auth.test` で bot の user id を取る。取れなければ 14
14. Runtime（掃除と復旧を含む）、app ごとの Slack の受信

ロックの fd は閉じずにホストが持ち続け、プロセスが終わればカーネルが手放す。`kill -9` の直後でも、同じ Instance や同じ Slack の app をすぐに起こせる。

中継の名前とコンテナ・ネットワークの名札には、Kurumi Home の識別子と Instance の名前を入れる（`src/docker-names.ts` の `dockerNames`）。起動時の掃除は自分の名札の付いたものだけを消すので、本番と開発で同じ名前の Instance を使ってもぶつからない。

## CLI と更新の排他

CLI のコマンドは、Kurumi Home への触り方で 3 つに分かれる。

| 種類 | コマンド | 更新との関係 |
| --- | --- | --- |
| 状態を変える | `connection add`・`replace`・`stop`・`resume`・`remove`・`import`・`discard-credentials`、`instance create`・`set`・`remove`、`agent set`、`migrate`、`launch-agent install`・`remove` | 操作の始めから終わりまで `update.lock` を共有で持つ |
| 読むだけ | `connection list`、`instance list`、`instance show` | ロックを取らず、いつでも動く |
| Kurumi Home を開かない | `update`、`image prepare`、`slack create-app`、`completion zsh` | 関係しない |

- 更新の最中に状態を変える操作を流すと、`an update is running; try again when it has finished` で止まる。
- 状態を変える操作が動いている間に更新を流すと、更新は何も変えずに止まる。
- 読むだけの操作も、形の合わないものは読まない。`instance show` は DB のマイグレーションが合わなければ止まる。
- 本番の CLI は、同じ Kurumi Home で動いている Host の Release が自分と違えば、状態を変える操作を拒む。Host の Release は `host.lock` の中身で見る。開発では確かめない。

## 終了コード

Host の終了コードを次に示す。

| コード | 意味 |
| --- | --- |
| 10 | 更新が `update.lock` を排他で持っている。または、同じ Instance の別のホストが `host.lock` を持っている |
| 11 | macOS ではない。Instance の名前が不正、または Instance が無い。Kurumi Home を開けない（所有者が違う、`home.json` が不正、無いか空の置き場所）。DB のマイグレーションが合わない。Instance か Agent の設定が足りないか不正（Slack の app を割り当てた Agent が無い、Slack の利用者が無い、app を割り当てた Agent に git の名前かメール、モデルか GitHub の割り当てが無い）。app を割り当てた Agent の設定の置き場所が無い |
| 12 | Docker が動いていない |
| 13 | 本番で、今の Release のイメージの記録が無い。または、イメージが Docker に無い |
| 14 | Connection の保管が無い。保管があるのに鍵のファイルが無いか合わない。鍵の場所が Kurumi Home の内側にある。Assignment か Channel の指す Connection が保管に無い（古い台帳にあれば `kurumi connection import` を案内する）。Agent の名前を出す。bot のトークンで bot の user id を取れない |
| 15 | Channel の Slack の app を、別の Instance が使っている。Connection の名前を出す |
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
| LaunchAgent | `~/Library/LaunchAgents/dev.kurumi.host.<instance>.plist` |
| 本番の Kurumi Home | `~/.kurumi/` |
| 開発の Kurumi Home | `<worktree>/.kurumi/` |
| 所有者と識別子 | `<Kurumi Home>/home.json` |
| 更新のロック | `<Kurumi Home>/update.lock` |
| Connection の保管 | `<Kurumi Home>/connections.db` |
| 保管の鍵 | `~/.local/share/kurumi/keys/<Kurumi Home の id>.key` |
| イメージの ID | `<Kurumi Home>/images/<commit>` |
| backup | `<Kurumi Home>/backups/<UTC の時刻>-<直前の commit>-to-<commit>/` |
| ホストのロック | `<Kurumi Home>/instances/<instance>/host.lock` |
| DB | `<Kurumi Home>/instances/<instance>/kurumi.db` |
| 私設 CA | `<Kurumi Home>/instances/<instance>/ca/` |
| ログ | `<Kurumi Home>/instances/<instance>/logs/host.log` |
| Agent の設定の置き場所 | `<Kurumi Home>/instances/<instance>/agents/<agent>/config/` |
| Workspace | `<Kurumi Home>/instances/<instance>/agents/<agent>/work/` |
| Memory | `<Kurumi Home>/instances/<instance>/agents/<agent>/work/memory/`（目次は `MEMORY.md`） |
| HOME | `<Kurumi Home>/instances/<instance>/agents/<agent>/home/` |
| Session のファイル | `<Kurumi Home>/instances/<instance>/agents/<agent>/sessions/<id>/cfg` |

Workspace と HOME は Agent ごとに 1 つで、その Agent のすべての会話のターンが使う。Workspace はターンの作業ディレクトリになる。`cfg` だけが Session ごとで、`conversation reset` で新しくなる。

会話ごとだった `workspaces/<channel>/<conversation>/{work,home}` は、Host の起動で、Workspace と HOME の `conversations/<channel>/<conversation>/` へ移る。移す先が既にあれば、元の場所に残す。

## 本物での確認の手順

隔てた Kurumi Home・LaunchAgent で Release の導入と更新を確かめる手順は、[`src/real/README.md`](src/real/README.md) にある。

試験は偽の Slack で動くので、次は本番の環境でしか確かめられない。`kurumi-sandbox` のような検証用の非公開リポジトリを使う。

1. 資格情報の登録と一覧。`connection add --from` でモデル・GitHub・Slack の app を登録し、`connection list` に 3 つが `usable` で出ること。
2. 本番の Instance の 1 往復。LaunchAgent で動く `prod` に Slack の DM で文を送り、返事が届くこと。`host.log` に `startup check failed` が出ていないこと。
3. 開発の Instance を並べて起動する。worktree の Kurumi Home に別の Slack の app を登録し、`dev` を作って割り当て、`prod` を動かしたまま前面で起動する。`dev` の app に DM を送って、`dev` だけが返事をし、`prod` のターンが消えないこと。
4. 同じ Slack の app を 2 つの Instance に割り当てる。`prod` の app を worktree の Kurumi Home にも登録して `dev` の Agent に割り当て、起動する。`dev` が終了コード 15 で止まり、`prod` が受信を続けること。
5. `kill -9` からの再起動。`prod` のホストの process を `kill -9` し、launchd が起動し直して、`host.log` に再び `"event":"connected"` が出ること。
6. 更新。`kurumi update` を流し、`connected prod` が出て終わり、`prod` が DM に返事をすること。
