# Connector の Action と承認

エージェントは、Agent に割り当てた Connection の Connector の Action を `kurumi-action`（予約名 `kurumi.invalid` への要求）で見つけて呼ぶ。Action はネットワークも Credential も持たない Connector Sandbox で動き、Action が出す要求は Host に戻って Credential Gateway の判断を通る。Default Decision が ask なら、Host は要求を持ったまま利用者の DM に Approval Request を出し、許されたときだけ Credential を付けて送る。ファイルは `--file` で渡し、Action が書いたファイルは `--out` で受け取る。

## Sub-features

- `ca-discover` 指示に Action の名前を書かなくても、エージェントが `kurumi-action list` と `describe` で見つけて呼ぶ。
- `ca-approve` 承認の要る要求が DM の Approval Request になり、許すと 1 回だけ送られる。「全体を見る」で要求の全体がモーダルに出る。
- `ca-always` 「今後も許す」のモーダルで候補を選んで確定すると、Rule が足され、今回の要求も送られる。
- `ca-deny` 断ると送られず、`approval-denied` で記録される。
- `ca-files` `--file` で渡したファイルを Action が読み、Action が書いたファイルが `--out` の置き場に返る。

## How to get to it (user POV)

- CLI で Connector を足して Connection の Route にし（`connector add`・`connection route add --connector`）、Agent に割り当てる（`assignment add`）。
- Slack の DM で、Action の名前を書かずに仕事を頼む。承認の要る要求は、利用者の DM のボタンで許すか断る。

## Driving it with verify-kurumi

Preconditions:

- 既定の `up.sh` の run。手元で書いた Connector の package を 1 つ用意する。中身は `package.json` と、Codemode の plugin を default export する `index.js`。plugin は `rl.setName(<名前>)`、`rl.setCredential(staticCredential({ ..., targets }))`（宛先）、`rl.registerAction` を持つ。`rl.setCredential` を呼ばない package は、宛先を宣言しないので `connector add` が `the connector declares no destination` で断る。Connector の名前は英小文字で始め、英小文字と数字だけで書く（`-` は Codemode が読めない）。`rl.setName` の名前と `connector add` に渡す名前は同じにする。違うと Connector Sandbox が `no connector named <名前>` で終わり、`connector add` は `docker run` の失敗として落ちる。
- 承認を確かめるときは、Action の要求の宛先を公開のエコーサービス（例 `https://postman-echo.com`）にする。ファイルだけを確かめるときは、要求を出さない Action でよい。
- 要求を出す Action は、`/opt/connector/node_modules/@shiftlabs/codemode/dist/index.js` から `staticCredential` と `credentialJson` を絶対 path で import し、`credentialJson(ctx, <credential>, <id>, { target, method, path, headers, body })` で送る。`body` は文字列にする（`JSON.stringify`）。オブジェクトのままだと `action-failed` になる。

- **足して割り当てる。** `kcli connector add <名前> --from <package の path>` が `pinned <名前> <digest>` を出す。`printf 'made-up-value\n' | kcli connection add <conn> --destination <宛先の host> --header authorization --format 'Bearer {value}'`、`kcli connection route add <conn> --connector <名前> --yes`、`kcli assignment add <conn>`（Default Decision は ask。ファイルだけなら `--allow`）。
- **見つけて呼ぶ。** `dm "<Action の名前を書かない依頼>。最後に DONE <結果> とだけ答えて"`、`wait DONE --since <数> --timeout 240`。会話記録（`$RUN/home/agents/kurumi/sessions/<session>/cfg/projects/`）と `tool_calls` に `kurumi-action list`・`describe`・`call` が並ぶ。
- **Approval Request のボタン。** 承認の要る依頼を送り、`wait 承認依頼 --since <数>` で Approval Request を待つ。`buttons --since <数>` が、その投稿の `approval:view`（全体を見る）・`approval:approve`（今回だけ許す）・`approval:always`（今後も許す、候補があるときだけ）・`approval:deny`（断る）を出す。`value` は承認の id。押すのは `press D1 <ts> <action_id> <value>`。最後の依頼の今回だけ許すなら `bun $S "$RUN" press $(bun $S "$RUN" buttons --since <数> | jq -r 'select(.action_id=="approval:approve") | "\(.channel) \(.ts) \(.action_id) \(.value)"' | tail -1)`。
- **承認依頼の DM の中身。** Approval Request の中身は `text` でなく `blocks` にある。`bun $S "$RUN" posts --since <数> | jq -c 'select(.blocks) | .blocks'` で読む。宛先・method・伏せた path・クエリの個数・本文の大きさ・依頼した人が載り、本文とクエリの値は載らない（会話の履歴に残さないため。全体は「全体を見る」のモーダルで見る）。
- **全体を見る。** `approval:view` を押すと、`views` の最後の行に「承認依頼の全体」のモーダルが出る。メソッド、宛先、path、ヘッダーの名前、本文（例 `{"note":"hello-133"}`）が載る。
- **今回だけ許す。** `approval:approve` を押すと、`gateway_requests`（`select path,approval,outcome,refusal,status,send_started_at from gateway_requests where host like '%postman%'`）の行が `approved|sent||200` になる。`updates` の最後の行で、DM の Approval Request が `` :white_check_mark: <@U1> が今回だけ許しました。`POST` `postman-echo.com`（Connection `<conn>`） `` の文に書き換わる。
- **今後も許す。** `approval:always` を押すと、`views` の最後の行に `callback_id` が `approval:always` のモーダルが出る。候補は狭い順で、選択肢の `value` は `0` から始まる番号。`submit 0` で確定すると、`kcli rule list` に `<id>	kurumi	<conn>	allow	POST	postman-echo.com	/post	approval	*	*` の行（タブ区切り、`source` の列は `approval`）が足され、行は `approved|sent||200` になる。書き換えた文は `今回だけ` の無い `<@U1> が許しました。` で、`今後も許す Rule を足しました: POST postman-echo.com /…` が付く（path は伏せる）。次の手順のために `kcli rule remove <id>` で Rule を消す。
- **断る。** もう 1 回頼んで `approval:deny` を押すと、行は `denied|refused|approval-denied` で、`status` と `send_started_at` が空。書き換えた文は `:no_entry: <@U1> が断りました。`。エージェントは `approval-denied` を答える。
- **ファイル。** `dm "a.txt に <文> を書き、<Connector の説明> に渡して、返ったファイルの中身を DONE <中身> で答えて"`。エージェントは `--file ./a.txt --out <dir>` を自分で付け、答えの `files` に返ったファイルの path が出る。作業場所の `$RUN/home/agents/kurumi/work/<dir>/` に同じ中身がある。
- **後始末。** `down.sh` の後、`ps -Ao ppid,command | awk '$1==1 && /bun / && /(fake-connector|fake-cli|connector-sandbox)/'` が空で、`docker ps -a --filter "label=kurumi.agent=$id"` が空である。コンテナの名前には run の印が無いので、Kurumi Home の識別子の名札で絞る。`down.sh` は `home/` を消すので、識別子は `down.sh` の前に `id=$(jq -r .id "$RUN/home/home.json")` で読んでおく。

## Gotchas

- Approval Request に答えられるのは、Kurumi Home の利用者（`U1`）が、依頼を出した DM のメッセージで押したときだけである。`--user U2` や違う `ts` で押すと、何も起きず依頼は待ったまま、`host.log` に `approval-rejected` が出る。
- 足した Connector の中身を変えたら、`connector add` ではなく `connector update <名前>` で固定し直す（`add` は `already added` で断る）。`package.json` の `version` も上げる。
- 「今後も許す」で足した Rule が残ると、同じ形の要求は承認なしで送られ、Approval Request が出ない。
- Credential Gateway は loopback と private のアドレスへの送信を断るので、手元に起こした偽の上流には届かない。動いている Host には上流を差し替える設定も無い。承認の確かめは公開のエコーサービスに作った値で送る。
- `up.sh --github real` が作る GitHub の Connection（`gh` 用の付け方）には、同梱の `github` の Connector の Route を足せない（付け方が食い違う）。同じ PAT で別の Connection（`--header authorization --format 'Bearer {value}'`）を作って Route にする。
- Action の要求の path が `/` で始まると、承認の前に `malformed` で断られる。path は宛先の `baseUrl` の path に続く部分を、先頭の `/` を外して書く。断りの文が直し方を書くので、Action が受け取る文と `gateway_requests` の `refusal` を見る。
- Connector のイメージは Connector の中身（`images/connector-sandbox/`）の要約値でタグが決まる。そこを変えたコードで起こすときは、`up.sh` の `image prepare` が新しいイメージを作るので数分かかる。
- `staticCredential` の `targets` の各宛先には `methods`（例 `['POST']`）を書き、要求に付けるヘッダーは `allowedHeaders` に並べる。`methods` が無いと、`connector add` は `connector <名前> cannot be used: the declaration has an unknown shape` で断る。
- 2026-12-04 に 5 つとも通した（Action を 2 つ持つ 1 つの Connector と、Default Decision が ask の 1 つの Connection で。要求を出さないファイルの Action は承認を待たない）。
