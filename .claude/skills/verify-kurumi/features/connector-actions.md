# Connector の Action と承認

エージェントは、Agent に割り当てた Connection の Connector の Action を `kurumi-action`（予約名 `kurumi.invalid` への要求）で見つけて呼ぶ。Action はネットワークも Credential も持たない Connector Sandbox で動き、Action が出す要求は Host に戻って Credential Gateway の判断を通る。Default Decision が ask なら、Host は要求を持ったまま利用者の DM に Approval Request を出し、許されたときだけ Credential を付けて送る。ファイルは `--file` で渡し、Action が書いたファイルは `--out` で受け取る。

## Sub-features

- `ca-discover` 指示に Action の名前を書かなくても、エージェントが `kurumi-action list` と `describe` で見つけて呼ぶ。
- `ca-approve` 承認の要る要求が DM の Approval Request になり、許すと 1 回だけ送られる。
- `ca-deny` 断ると送られず、`approval-denied` で記録される。
- `ca-files` `--file` で渡したファイルを Action が読み、Action が書いたファイルが `--out` の置き場に返る。

## How to get to it (user POV)

- CLI で Connector を足して Connection の Route にし（`connector add`・`connection route add --connector`）、Agent に割り当てる（`assignment add`）。
- Slack の DM で、Action の名前を書かずに仕事を頼む。承認の要る要求は、利用者の DM のボタンで許すか断る。

## Driving it with verify-kurumi

Preconditions:

- 既定の `up.sh` の run。手元で書いた Connector の package を 1 つ用意する。中身は `package.json` と、Codemode の plugin を default export する `index.js`。plugin は `rl.setName(<名前>)`、`staticCredential` の `targets`（宛先）、`rl.registerAction` を持つ。Connector の名前は小文字と数字だけ（`-` は Codemode が読めない）。
- 承認を確かめるときは、Action の要求の宛先を公開のエコーサービス（例 `https://postman-echo.com`）にする。ファイルだけを確かめるときは、要求を出さない Action でよい。

- **足して割り当てる。** `kcli connector add <名前> --from <package の path>` が `pinned <名前> <digest>` を出す。`printf 'made-up-value\n' | kcli connection add <conn> --destination <宛先の host> --header authorization --format 'Bearer {value}'`、`kcli connection route add <conn> --connector <名前> --yes`、`kcli assignment add dev <conn>`（Default Decision は ask。ファイルだけなら `--allow`）。
- **見つけて呼ぶ。** `dm "<Action の名前を書かない依頼>。最後に DONE <結果> とだけ答えて"`、`wait DONE --since <数> --timeout 240`。会話記録（`$RUN/home/instances/dev/agents/kurumi/sessions/<session>/cfg/projects/`）と `tool_calls` に `kurumi-action list`・`describe`・`call` が並ぶ。
- **承認と拒否。** 承認の要る依頼を送ると、偽の Slack の DM に Approval Request の投稿が出る。ボタンを押して許すと、`gateway_requests` の行が `approval approved`・`outcome sent`・`status 200` になり、DM の承認依頼が結果の文に書き換わる。もう 1 回頼んで断ると `refused approval-denied` で、`status` と `send_started_at` が空。
- **ファイル。** `dm "a.txt に <文> を書き、<Connector の説明> に渡して、返ったファイルの中身を DONE <中身> で答えて"`。エージェントは `--file ./a.txt --out <dir>` を自分で付け、答えの `files` に返ったファイルの path が出る。作業場所の `$RUN/home/instances/dev/agents/kurumi/work/<dir>/` に同じ中身がある。
- **後始末。** `down.sh` の後、`ps -Ao ppid,command | awk '$1==1 && /bun / && /(fake-connector|fake-cli|connector-container)/'` が空で、`docker ps -a` にこの run の `kurumi-connector` のコンテナが無い。

## Gotchas

- `slack.ts` には、承認のボタンを読む口も押す口も無い（#133）。直るまでは、`packages/slack-channel/src/testing.ts` の `fakeSlack.sendAction` を呼ぶ口を足した `slack.ts` の写しを scratchpad に作り、偽の Slack をその写しで起こし直して押す。
- Credential Gateway は loopback と private のアドレスへの送信を断るので、手元に起こした偽の上流には届かない。動いている Host には上流を差し替える設定も無い。承認の確かめは公開のエコーサービスに作った値で送る。
- `up.sh --github real` が作る GitHub の Connection（`gh` 用の付け方）には、同梱の `github` の Connector の Route を足せない（付け方が食い違う）。同じ PAT で別の Connection（`--header authorization --format 'Bearer {value}'`）を作って Route にする。
- Action の要求の path を宛先の `baseUrl` と食い違う形で書くと、承認の前に `malformed` で断られる。断りの文が直し方を書くので、Action が受け取る文と `gateway_requests` の `refusal` を見る。
- Connector のイメージは Connector の中身（`connector-container/`）の要約値でタグが決まる。そこを変えたコードで起こすときは、`up.sh` の `image prepare` が新しいイメージを作るので数分かかる。
