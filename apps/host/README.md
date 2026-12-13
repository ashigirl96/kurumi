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

## 常駐

`kurumi-launchd`（`apps/launchd` の Effect CLI。`bun run launchd` も同じ）が、Host と Web を、この checkout から launchd の LaunchAgent として動かす。ログインすると起き、落ちたら launchd が 10 秒ほどで起こし直す。CLI は常駐させない。どちらも既定の Kurumi Home（`~/.kurumi`）と port（7420・5173）で動く。

| | Host | Web |
| --- | --- | --- |
| label | `dev.kurumi.host` | `dev.kurumi.web` |
| plist | `~/Library/LaunchAgents/dev.kurumi.host.plist` | `~/Library/LaunchAgents/dev.kurumi.web.plist` |
| 動かすもの | `bun apps/host/src/main.ts`（作業ディレクトリは checkout） | `bun src/server.ts`（作業ディレクトリは `apps/web`、`NODE_ENV=production`） |
| ログ | `~/Library/Logs/kurumi/host.log` | `~/Library/Logs/kurumi/web.log` |

```sh
(cd apps/launchd && bun link)     # ~/.bun/bin/kurumi-launchd を、この checkout の apps/launchd/src/main.ts に繋ぐ
kurumi-launchd --completions zsh > ~/.zsh/completions/_kurumi-launchd   # Zsh の補完
kurumi-launchd install         # plist を書いて登録し、両方を起こす。もう一度流すと書き直して起こし直す
kurumi-launchd uninstall       # 両方を止めて plist を消す（ログは残す）
kurumi-launchd status          # launchd の状態・pid・最後の終了コード。Host 自身の状態は bun run kurumi status
kurumi-launchd restart web     # Web だけを起こし直す。Host と走っている Run には触らない
kurumi-launchd restart host    # Host を起こし直す。走っている Run は中断して片付ける
kurumi-launchd stop host       # 止める（次のログインか start までそのまま）
kurumi-launchd start host
kurumi-launchd logs web        # ログの末尾を追う
```

- 入場: 最初の 1 回だけ、Finder で `~/.kurumi/web.webloc` を開く（⌘⇧G で `~/.kurumi` へ行き、ダブルクリック）か、`open ~/.kurumi/web.webloc` を流す。入場のトークンはそのブラウザの `localStorage` に残るので、以降は http://localhost:5173 のブックマークから開ける。入場のトークンはログに出さない。
- 再起動と認証: Host は起動のたびに `host-token` を替える。Web の中継と CLI は要求のたびにそれを読むので、どちらも起こし直さずに繋がる。Web の入場のトークン（`web-token`）は再起動しても変わらない。Web が先に起きて Host がまだ無い間、中継は 503 を返す。
- 停止: launchd は SIGTERM を送り、60 秒（`ExitTimeOut`）待つ。Host はその間に、走っている Run のコンテナと Credential Gateway を消して終わる。
- Credential Gateway への経路: Agent Sandbox は Run の一時ディレクトリの Unix ソケット（`gateway.sock`）を、Docker Desktop のファイル共有（VirtioFS）を通して使う。Host がソケットで待てないと、Run はソケットのパスと errno を含む error で失敗する。コンテナからソケットに繋げないと、コンテナの入口 `kurumi-entry`（ソケットに繋げるか確かめてから CLI を起こす）が CLI を起こさずに終わり、Run は `the agent sandbox could not reach the Credential Gateway through its Unix socket; see the Host log for the cause` で失敗する。原因の errno は、Host のログ（`~/Library/Logs/kurumi/host.log`。端末で起こしたなら標準エラー）に `kurumi-entry: cannot reach the Credential Gateway at /run/kurumi/gateway.sock: <errno>` の行で出る。
- Docker Desktop が macOS の Unix ソケットを VirtioFS の共有でコンテナに渡せることは、リリースノート（4.86.0）にだけ書かれ、マニュアルは約束していない。Docker Desktop を上げた後や、ファイル共有の方式を VirtioFS から替えた後に上の失敗が出たら、これを疑う。壊れても Agent Sandbox が外へ出られなくなるだけで、隔離は破れない。
- PATH: launchd の PATH は `/usr/bin:/bin:/usr/sbin:/sbin` だけなので、`install` が `bun` と `docker` の場所を plist に書く。Host の起動には Docker が要らないので、ログインの直後に Docker Desktop より先に起きてよい。Docker が起きる前に始めた Run は失敗する。
- 二重起動: 同じ port の 2 つ目の Host は、port を取れずに落ち、`host-token` を書き替えない。`install` は、7420 か 5173 を launchd のほかのプロセス（端末の `bun run host` など）が持っていれば断る。常駐の間に開発で手で起こすなら、`KURUMI_HOME`・`KURUMI_HOST_PORT`・`KURUMI_WEB_PORT`・`KURUMI_HOST_URL`・`KURUMI_WEB_ORIGIN` を別の値にするか、`kurumi-launchd stop host` で止めてから起こす。
- 動かすコード: plist は `install` を流した checkout を指す。branch を替えたり pull したりしたら `restart` で反映する。worktree からの `install` は断る（worktree は消えるため）。

## CLI を `kurumi` で呼ぶ・Zsh の補完

```sh
(cd apps/cli && bun link)                                  # ~/.bun/bin/kurumi を、この checkout の apps/cli/src/main.ts に繋ぐ
kurumi --completions zsh > ~/.zsh/completions/_kurumi      # fpath にあるディレクトリに置き、新しいシェルで効く
```

補完は Effect CLI の `--completions` が CLI の定義（`apps/cli/src/main.ts` の Command・Flag・Argument と説明）から作る。補完のための定義はほかに持たない。コマンド・サブコマンド・オプションと、Template の名前（`connection add` の引数）を補う。Connection の名前と Run の id は Host に聞かないと分からないので補わない。CLI のコマンドやオプションを変えたら、2 行目を流し直す。外すときは `bun unlink`（`apps/cli` で）と `_kurumi` を消す。

## 操作

Web は最初に Default Agent を開く。左の Agents から Agent を選ぶと、その Agent の Grants・Actions・Runs・Sessions・Schedules・Settings を開ける。新しい Session への送信と Schedule の登録は、選んだ Agent が対象になる。Shared の All activity では全 Agent の Runs・Sessions・Schedules を見渡せる。Connections と Host も Shared にある。

| 操作 | CLI | Web |
| --- | --- | --- |
| Host の状態 | `kurumi status` | Host |
| Agent の一覧・作成・Default Agent の変更・削除 | `kurumi agent list`・`kurumi agent create <名前>`・`kurumi agent default <名前>`・`kurumi agent delete <名前>` | Agents の New agent、選んだ Agent の Settings で Make default・Delete |
| Connection の一覧・雛形 | `kurumi connection list`・`kurumi connection templates` | Connections |
| Connection を足す（Grant は作らない） | `printf %s "$TOKEN" \| kurumi connection add anthropic [--name <名前>]` | Connections の add |
| Connection の Credential を替える | `printf %s "$TOKEN" \| kurumi connection replace <名前>` | Connections の Replace a credential |
| Grant の一覧・追加・削除 | `kurumi grant list [--agent <Agent>]`・`kurumi grant add <Connection> [--agent <Agent>]`・`kurumi grant remove <Connection> [--agent <Agent>]` | Grants の表・Grant a connection・Revoke |
| Grant の Plugin を有効・無効にする（無効にしても Credential は使える） | `kurumi grant plugin enable <Connection> [--agent <Agent>]`・`kurumi grant plugin disable <Connection> [--agent <Agent>]` | Grants の行の Plugin のスイッチ |
| Connection を消す（すべての Agent のその Grant も消える） | `kurumi connection remove <名前>` | Connections の remove |
| Action の一覧 | `kurumi action list [--agent <Agent>]` | Actions |
| Message を送る | `kurumi send [--session <Session> \| --agent <Agent>] [--detach] '<テキスト>'` | Runs の Send a message（Session を選ぶ）、Sessions の詳細の Send a message（その Session に送る） |
| Message の状態と Reply | `kurumi message show <id>` | Sessions の詳細の Message と Reply |
| Run の一覧・詳細 | `kurumi run list`・`kurumi run show <id>` | Runs |
| Run を止める | `kurumi run cancel <id>` | Runs の Run の詳細の stop |
| Session の一覧・詳細（Message と Reply） | `kurumi session list [--agent <Agent>]`・`kurumi session show <id>` | Sessions |
| Session を消す | `kurumi session remove <id>` | Sessions の詳細の remove |
| Agent Sandbox に入る | `kurumi shell [--session <Session> \| --agent <Agent>]` | 無い（Web は Shell を開かず、Shell が開いている Session への送信の断りだけを出す） |
| Schedule の一覧・詳細（Occurrence） | `kurumi schedule list [--agent <Agent>]`・`kurumi schedule show <id>` | Schedules（行の Show で詳細と Occurrence。Occurrence から Run と Session を開ける） |
| Schedule を登録する | `kurumi schedule add <名前> --prompt <依頼の文> [--agent <Agent>] (--once <日時> \| --cron '<式>' \| --every-days <N> \| --every-weeks <N> --time <HH:MM> --anchor <日> [--weekdays <0-6,...>]) [--time-zone <時刻帯>] [--max-lateness-minutes <分>]` | Schedules の Add a schedule |
| Schedule を変える | `kurumi schedule set <id> [--name <名前>] [--prompt <依頼の文>] [規則の flag] [--max-lateness-minutes <分>]` | Schedules の詳細の Edit the schedule |
| Schedule を一時停止・再開する | `kurumi schedule pause <id>`・`kurumi schedule resume <id>` | Schedules の行の Pause・Resume |
| Schedule を消す | `kurumi schedule rm <id>` | Schedules の行の Remove |

- Agent は、Agent Home・Session・Schedule・Grant を持つ隔離の単位である。`agent create` で作った Agent は Grant を持たず、`api.anthropic.com:443` を宛先に持つ Connection の Grant を足すまで Run を始められない。名前は作った後に変えられない。`--agent` を省く操作は Default Agent に当たる（`send` は新しい Session の Agent、`shell` は `--session` の Session の Agent か、無ければ Default Agent）。`send` と `shell` の `--session` と `--agent` は同時に指せず、Session は自分の Agent を決める。`agent delete` は、Default Agent と、Run か Shell が動いている・準備中の Agent を断る。消すと、Agent Home・Session・Schedule・Grant も消え、消している間の Agent はどの操作も受け付けない。途中で止まったら、同じ名前でもう一度消すか、Host の次の起動が続きを進める。消し終えれば、同じ名前で作り直せ、前の Agent の何も引き継がない。
- Schedule は時刻の規則（一度限り・cron・起点の日から数える N 日か N 週ごと）、依頼の文、遅れの上限の組で、`kurumi.db` に残る。登録・変更の応答と詳細は、状態（`active`・`paused`・`ended`）と、有効なときの次の予定の時刻を 3 件まで返す。時刻帯を省くと Host の時刻帯になり、遅れの上限を省くと一度限りで 24 時間、繰り返しで 1 時間になる。読めない規則・二度と起きない規則・過去の一度限りの日時は理由付きで断り、保存しない。規則を変える・一時停止から再開すると、その時刻より前の予定の時刻は処理の対象から外れる。詳細は、Occurrence（予定の回）を予定の時刻の新しい順に返し、Run を始めた回は Run の ID・Session の ID・Run の状態を、見送った回は理由（`late`・`previousRunning`）を添える。Schedule を消すと Occurrence も消え、始めた Run と Session は残る（Run は Occurrence との結び付きを失う）。
- Scheduler は、Host の起動の処理（残ったコンテナの片付け、実行中の Run の中断）の後に動き始め、有効な Schedule の次の予定の時刻のうち最も早いものか 1 分後の早い方で起きる（Schedule の登録・変更・再開でも起きる）。起きるたびに、Schedule ごとに 1 つのトランザクションで、`since` より後で今以前の予定の時刻のうち最新の 1 つだけを見て、その時刻の Occurrence があれば何もせず、遅れの上限を過ぎていれば `late`（上限ちょうどは過ぎていない）、同じ Schedule の Occurrence の Run が `running` なら `previousRunning` の見送りを書く。どちらでもなければ、新しい Session・Occurrence・Occurrence の Request・実行中の Run の行を 1 つのトランザクションで書き、同じ同期の区間で Run を始める。見送りの Occurrence は Run を持たず、Session も作らない。メモリには処理中の回の集合を持たず、前の回の Run が動いているかは `runs.status` で決める。
- Occurrence は、Schedule の依頼の文を、新しい Session の Occurrence の Request として書く。その Request は、書いた時点の Schedule の ID と名前、予定の時刻、Occurrence の ID を値として持ち、Schedule を消しても残る（Occurrence の記録は依頼の文を持たない）。Occurrence の Run は、Schedule の名前と ID と、予定の時刻を Schedule の時刻帯（一度限りは Host の時刻帯）で書いた前置きに、依頼の文を続けた 1 つの入力を、その Request の ID を `uuid` にして Agent に渡し、最初の result で入力を閉じる。Reply はその Request に答える。Occurrence の Request は、その Run だけが処理し、Run が Reply を出さずに終わると、Agent が読んだかにかかわらず返事なしになり、後の Run に渡らない。この Run は利用者の Message を引き受けず、動いている間にその Session へ送った Message は待ちになり、Run が終わった後の Run が処理する（止めた Run は、ほかの Run と同じく、止める前から待っていた Message のために次の Run を始めない）。Occurrence の Run が中断・失敗しても、やり直さない。一度限りの Schedule は、Occurrence を 1 つ書くと `ended` になる。
- Occurrence のための復旧の処理は無い。行を書いた後に Host が落ちると、起動の処理がその Run を `interrupted`（`host`）にし、同じ回の Run は始まらない。行を書く前に落ちた回は、何も書かれていないので、起動の後に最初から処理し直す。1 つの Schedule の処理が失敗しても、ほかの Schedule の処理は続き、同じ失敗のログは、その Schedule が成功するまで 1 度だけ出る。
- Agent は、Run の中から Codemode の `kurumi` Plugin（`kurumi.schedules.list` など 8 つの Action）で Schedule の一覧・詳細・登録・変更・一時停止・再開・削除をし、`kurumi.messages.send` で Remark（途中の発言）を出す（Action の一覧と使い方は `kurumi-actions.md`。入力の形は `actions.describe`）。Plugin は内部 API の定義（`packages/host-api` の `SchedulesGroup` と `apps/host/src/internal-api.ts` の Remark の group）から作った `operations.json` を読み、`https://kurumi.internal/api/...` を `fetch` で呼ぶ。Schedule の操作は、名札の Run の Agent の Schedule にだけ及ぶ（ほかの Agent の Schedule は一覧に出ず、取得・変更・削除は見つからない扱いになり、登録は名札の Agent のものになる。Host API は絞らない）。Run ごとの Credential Gateway が `kurumi.internal:443` を、名前を引かずに Host の内部 API に向け、Run ごとの乱数（32 バイトの 16 進）の名札を `x-kurumi-run` に付ける。Agent が同じヘッダーを付けても上書きする。内部 API は Host API とは別の `127.0.0.1` の口で、Schedule の操作と Remark を出す操作（`POST /api/messages`、入力は空でない `text` だけ）を持ち、同じ `Kurumi` の処理を呼ぶ。Remark は宛先の欄を持たず、Host が名札の Run と Session に記録してから、記録した Remark を返す。記録できなければ `500` と理由を返し、Host は再試行しない。Remark はどの Request にも答えず、Run の段階と終わり方を変えない。名札は、Run、Session、許す操作の名前（`schedules.list` のような Action の名前）の一覧を持ち、Host のメモリだけにある。Run の Agent Sandbox が動いている間だけ有効で、知らない名札・名札の無い要求・終わった Run の名札は `403` である。Host は要求の method と path から操作の名前を引き、名札の一覧に無ければ理由の文を付けて `403` で断る。Connection・Session・Run の操作と、Host API の Message の操作は内部 API に無いので、どの一覧にも無く `403` になる。許す操作は、Run を始めたときに、その Run が処理する Request の出どころから `apps/host/src/internal-api.ts` の 1 つの対応表で決まる。利用者の Request の Run には Schedule のすべての操作と `messages.send` を、Occurrence の Run には Schedule の一覧と取得（`schedules.list`・`schedules.get`）と `messages.send` だけを許す。元の Schedule が消えても変わらない。Run の events には、この通信が Connection `kurumi.internal`（利用者の Connection の名前に `.` は使えない）として出る。
- `shell` は、Run と同じ隔離の Agent Sandbox（同じ HOME・作業ディレクトリ・ネットワークの隔離・Credential Gateway）で bash を、端末を付けて動かす。標準入力が端末でなければ断る。Claude Code の設定と会話記録は見えず、Codemode の `kurumi` Plugin も出ず、`kurumi.internal` への要求は Credential Gateway が理由 `internal-api` で断る（`curl -v` の応答に `x-kurumi-refused` で出る）。bash の履歴は `/tmp` に向け、Agent Home に残さない。Grant と Denied Host は開いた時点のもので、`anthropic` の Connection の Grant は要らない。Shell も Run と同じく、自分の Codemode の設定（Plugin の有効な Grant の分だけ。`kurumi` Plugin と Action の案内は渡さない）を `tmp/runs/shell-<id>/` に持つ。`--session` を付けると、その Session の Session Workspace も `~/session` に見える。Session を指定した Shell は、Session が Run を動かしている間・次の Run が予定されている間・別の Shell が開いている間は開けず、開いている間は、その Session への Message の送信と Session の削除を理由 `shell` の `SessionBusy` で断る。閉じても待ちの Message の Run は始まらない。Shell は Run も Message も作らない。シェルの終了コードで終わり、端末を閉じるか CLI が落ちるか Host が止まると Agent Sandbox は消える（Host が落ちたときは、次の起動の、Kurumi Home の名札による片付けが消す）。Shell の Credential Gateway の記録は、種類・Connection の名前・宛先・port・method・応答の状態・断った理由の 7 項目だけを Host のログに出す。
- `connection list`・`connection templates` の行の末尾と、Web の Connections の表に、対応する Plugin が出る（無ければ `-`）。`grant list` と Web の Grants の表には、Grant ごとに Plugin が有効か（`grant list` は無効のとき `<Plugin> (disabled)`）が出る。**Plugin を無効にしても、その Connection の Credential は Credential Gateway が付けるので、Agent は使える**（Action を案内しなくなるだけ）。
- Agent が Connection を使ってよいかは Grant（`connections.db` の `grants` の表。Agent の id と Connection の名前の組と、Plugin の有効・無効）の有無だけで決まる。`connection add` は Grant を作らず、足した Connection はどの Agent の Run にも渡らない。Grant の追加・削除・Plugin の切り替えは `--agent` で Agent を指し、省くと Default Agent になる。Grant の Plugin は有効で始まる。同じ宛先の Connection は複数保管でき、1 つの Agent の Grant の中でだけ宛先が重ならない（重なる 2 つ目の Grant は断る）。Connection を消すと、その Grant も同じ文の中で消える。Run を始めるには、その Agent に `api.anthropic.com:443` を宛先に持つ Connection の Grant が要る。足りなければ、Agent の名前と `kurumi grant add <connection> --agent <名前>` を示して断る（Shell は求めない）。Run と Shell を始めるとき、Host はその Agent の Grant を 1 度だけ読み、その写しから Credential の表・Codemode の設定・Action の案内を作る。Grant を外す・Connection を消す・Credential を替えると、その Connection の Grant を持つ Agent の動いている Run と Shell（準備中を含む）は、取り消す操作の保管への commit と同じ同期の区間で合図を受けて止まり、Run は `interrupted`（`user`）で記録される。取り消した後に始める Run と Shell は、新しい Grant を読む。止まるのはその Connection の Grant を持つ Agent だけで、ほかの Agent は止まらない。Plugin の有効・無効の切り替えは取り消しではなく、動いている Run と Shell は止まらない（Credential はそのまま使える）。`connections.db` は `user_version` を持ち、版 0 から 1 に上げるときに 1 つのトランザクションで、古い有効・無効の表の有効な Connection を Default Agent に Grant し（Plugin の有効・無効は写す）、古い表を消す。無効だった Connection は保管に残し、Grant しない。
- 秘密は CLI では標準入力、Web では入力欄から Host に渡す。Host はどの応答にも秘密を入れない。
- `send` は、Host が Message を保存してから受け付けたと返すと、標準エラーに Message と Session の ID を出し、その Message に答えた Reply が出るまで待つ。待つ間は、その Message を渡した Run の Remark を、Session の詳細で読んで、記録の順に 1 度ずつ標準エラーに出す（その Message より前と、答えた Reply より後に記録された Remark は出さない）。Reply が出たら、Reply より前に記録された Remark を出し切ってから Reply の文を出す。`--detach` は受け付けられたらすぐ戻る。待っている間の終わり方は 3 つで、返事済みなら Reply の文を標準出力に出して 0 で終わる（失敗の Reply は、失敗の種類を標準エラーに出して 1 で終わる）。返事なしなら、Reply が無いことと、Message を渡した Run の終わり方を標準エラーに出して 1 で終わる。待ちのまま、動いている Run も次の Run の要求も無くなったら（自分の Message が、止められた Run から待ちに戻ったときなど）、次に送った Message の Run が処理することを標準エラーに出して 1 で終わる（自分の Message を渡した Run が止められたり失敗したりしていたら、その終わり方も添える）。
- Message の状態は、待ち（`pending`）・処理中（`delivered`）・返事済み（`answered`）・返事なし（`unanswered`）で、`GET /api/messages/:id` と `session show` が返す。処理中は、Agent が読んだことではなく、動いている Run に渡したことである。Run が動いていない Session に送った Message は、すぐ新しい Run に渡る。動いていて入力を受け付けている Session に送った Message は、待ちにならずにその Run に `uuid` と `priority: 'next'` を付けて渡り（処理中）、Agent は実行中のツールが終わった区切りで読んで、同じ Run の中で答える。1 つの Reply が、途中で渡した Message を含む複数の Message に答えることがある。待ちになるのは、入力を締め切った後と、止めている最中に送った Message で、その Run が終わったあとの次の Run が古い順に全部まとめて処理する。Run は、渡した Message のすべてに Reply が付き、その Session に待ちの Message が無くなると入力を閉じて成功で終わり、失敗の Reply があっても成功で終わる。
- `--session` を付けると、その Session の続きとして Run が動き、Agent は前の Run の会話を覚えている。付けなければ新しい Session ができる。会話をやり直したいときは、新しい Session で始める。同じ Session の Run は重ならず、異なる Session の Run は同時に動ける。モデルの API の Connection が無いときと `denied-hosts` が読めないときは、Message を保存せずに断る。
- Agent の HOME は Kurumi Home の `agents/<Agent の ID>/`（Agent Home）で、その Agent の全 Session の Run と Shell が `/home/kurumi` に読み書き可で mount する。Agent ごとに別で、ほかの Agent の Agent Home は見えない。共有だった旧い `agent/` は、起動のときに Default Agent の Agent Home へ 1 回の名前替えで移し、移す先が既にあればどちらも消さずに起動を止める。Run をまたいで残り、`~/CLAUDE.md` と `~/.claude/`（User Instructions）、Agent が入れた道具（`npm -g` と `pip install --user` は `~/.local` に入る）とそのキャッシュを置く。cwd は `~/workspace`（Workspace）で、その Agent の全 Session で共有する。Host は Workspace の競合を防がないので、同時に動く Run が同じファイルを書くと、片方が消えるか中身が混ざる。
- Session ごとの `sessions/<Session の ID>/workspace/`（Session Workspace）は、その Session の Run にだけ `~/session` として重ねる。Run をまたいで残り、`session remove` で消える。`/tmp` は Run の終わりに消える。
- Host は Run を始めるたびに、`agents/<Agent の ID>/` の `.claude/`・`workspace/`・`session/`・`.codemode/`（と `agents/<Agent の ID>/` 自身）・Session Workspace を、親から順に再帰しない `mkdir` と `lstat` で用意する。どれかが本物のディレクトリでなければ（Agent が symlink に替えたなど）、その path を挙げて Run を始めずに失敗し、リンクの先には何も作らない。
- Run ごとの `/cfg`（`CLAUDE_CONFIG_DIR`）には、`settings.json`・`skills`・`agents` の 3 つの symlink で Agent Home の `~/.claude/` を指させる。置き換えで保存するエディタで直しても、Agent が直しても、正本は Agent Home の `.claude/` の 1 つである。`CLAUDE.md` と `rules/` は、Claude Code が cwd から上へたどって読むので、リンクを作らない。会話記録は `CLAUDE_CODE_PROJECT_DIR_NAME=kurumi` で、cwd に依らず `projects/kurumi/` に置かれる。
- `run cancel` は動いている Run を中断し、コンテナと Credential Gateway を消してから、`interrupted`（`user`）になった Run を返す。終わった Run には何もしない。CLI が起動で `interrupt_cancel_queued_v1` を知らせていれば、まず `interrupt` で実行中のターンと CLI の列の Message を止め、応答の後に入力を終えて、CLI が終わるのを待つ。知らせていないときと、5 秒で終わらないときは、`close()` で止める（`close()` だけでは、CLI が終わるまでの数秒、Agent がツールを呼び続けうる）。止めた Run に渡した Message のうち Reply が付いていないものは、コンテナを消した後に会話記録で照合する。Agent が読んでいないと確かめられたものは待ちに戻り、会話記録に uuid があるものと、確かめられないもの（CLI を起こした後で会話記録が無い、リンクなど通常でないファイル、読めない行がある、1 行が上限を超える）は、Agent が読んだかもしれないので返事なしになり、次の Run に渡し直さない。CLI を起こす前に止まった Run の Message は、会話記録を見るまでもなく待ちに戻る。止めただけでは、Host は次の Run を始めず、止める前に立っていた次の Run の要求も消える。止めている最中に送られた Message は、止め終わった後の次の Run が、待ちに戻った Message と一緒に古い順に処理する。止めた後は、同じ Session で次の Message を送れ、Agent は止めた Run の会話の続きから、ツールの呼び出しが途中で終わったことを知って動く。
- `message show <id>` は、Message の状態と、答えた Run の id と、Reply（成功か失敗の種類と文）を出す。`session show` と Web の Sessions は、動いている Run と、その Session の Message（Request・Reply・Remark）を Host が記録した順に出し、その後に Run の一覧を出す。Request は状態と文を、Reply は成否と答えた Request の id と文を持つ。Reply の位置は記録した順のままで、どの Request に答えたかは参照で示す。`run list`・`run show` の Run は、自分が出した Reply と、答えた Request の無い処理の結果（`results`：文・成否・失敗の種類・時刻）を持ち、Message の文は持たない。Web の Run の詳細も、その結果を Reply と分けて出す。Occurrence の Run は、`occurrence`（Occurrence と Schedule の ID）も持つ。Occurrence の Request は、Schedule の名前と ID と予定の時刻を、その Schedule を消していればそのことも出す。
- 前の Run のコンテナが残っている Session は、Host がそのコンテナを消せたと Docker で確かめるまで、Message を保存せずに `session <id> is busy: the old agent sandbox is not confirmed gone; ...` で断る。`session remove` も同じく断る。別の Session の Run は断らない。消えた後に同じ操作を送り直せば受け付けられる。`session show` の `stale sandbox` が、残っているか（Docker に問い合わせられないときも `yes`）を出す。
- `status` の `leftover sandboxes` は、動いている Run に当たらない Agent のコンテナの数を出す（Docker に問い合わせられないときは `unknown`）。残ったコンテナは Agent Home と Workspace に書けるままなので、0 でなければ Docker で確かめる。
- Session・Run の記録と作業ファイルは Kurumi Home に残り、Host を起こし直しても見られる。Host を止めると、走っている Run を中断し、コンテナと Credential Gateway を消してから終わり、その Run は `interrupted`（`host`）になる。Host が落ちたときに動いていた Run も、次の起動で `interrupted`（`host`）になり、Tool Call と Credential Gateway の出来事は残らない。Host は Run を再実行せず、起動のあとに自分から Run を始めない。落ちたときに Run に渡していた Message は、残ったコンテナを消した後に、会話記録だけで照合する（CLI を起こしたかは分からない）。読んでいないと確かめられたものは待ちに戻り、それ以外は返事なしになる。渡していなかった待ちの Message は待ちのまま残って、次に Message を送ったときの Run が、待ちに戻った Message と一緒に処理する。
- `session remove` は、その Session の会話記録と Session Workspace と Run の記録を一緒に消す。Agent Home と Workspace は残る。Run が動いている間は断り、消している間の Message は `session <id> is busy: it is being removed` で断られる。Agent が会話記録の置き場に置いたシンボリックリンクは、リンクそのものだけを消し、リンクの先は消さない。Host が消す途中で落ちても、次の起動の後の Session は、全部残っているか、一覧に無いかのどちらかになる。
- Session・Run・Message の記録は、Kurumi Home の直下の `kurumi.db` に置く。Request・Reply・Remark は 1 つの `messages` の表に、記録した順の番号を付けて置く。Host の 1 本の接続が書き、`journal_mode` は WAL、`synchronous` は FULL、外部キーは ON である。スキーマの版は `user_version` に持ち、起動のときに足りない手順を 1 つのトランザクションで当てる。新しい `kurumi.db` には版 7 の基準を当ててから全部の手順を当てるので、新しい DB も古い DB も同じ手順を通る。手順を通した後の最新のスキーマは `src/db/__snapshots__/schema.test.ts.snap` に試験が書き、手順を足すと `bun test --update-snapshots` で書き直すまで試験が落ちる。`kurumi.db` の版が Host の知る版より新しいと、Host は起動を止める（新しい版の Host が書いた `kurumi.db` を、古い Host に使わせない）。版 1〜6 の `kurumi.db` も、版を挙げて起動を止める。`sqlite3 <Kurumi Home>/kurumi.db` で中を読める。
- `kurumi.db` が無い（`user_version` が 0 の）のに `sessions/` に Session のディレクトリがあると、Host は何も入れずに起動を止め、そのディレクトリの path を出す。起動は `kurumi.db` に行の無い Session のディレクトリを消すので、そのまま起こすと会話記録が消える。
- 起動のときは、残ったコンテナを消し、`kurumi.db` と `connections.db` をこの順に開いて（古い形ならそれぞれ移す）、`tmp/` と、`kurumi.db` に行の無い Session のディレクトリを消し、旧い `work/` と会話記録の `-work` を Agent Home の形へ移してから、動いていた Run が渡した Message を会話記録で照合し、その Run を `interrupted`（`host`）にする。Scheduler はその後に動き始める。
- 会話記録が消えたり壊れたりした Session の Run は、`the conversation transcript is lost` で始めずに失敗する。CLI を起こしていないので、渡した Message は待ちのまま残る。新しい Session で始めれば続けられる。

```text
<Kurumi Home>/
  etc/claude-code/                 # Kurumi Instructions。起動のたびに repo の正本で置き換え、/etc/claude-code に読み取り専用で mount する
    CLAUDE.md
    .claude/rules/kurumi-actions.md  # 空のファイル。Run が自分の Action の案内を重ねる mount 先（読み取り専用の mount の中に Docker は作れない）
    .claude/skills/
  tmp/runs/<id>/codemode/config.json   # その Run か Shell の Codemode の設定（秘密は偽の値）。~/.codemode と /.codemode に読み取り専用で mount し、Run の後に消える
  tmp/runs/<id>/kurumi-actions.md      # その Run の Action の案内。Run だけが /etc/claude-code/.claude/rules/kurumi-actions.md に重ねる
  agents/<Agent の ID>/            # Agent Home。/home/kurumi（HOME）に mount する。Agent の全 Session が共有し、Run をまたいで残る
    CLAUDE.md  .claude/            # User Instructions（Host が .claude/ を必ず作る）
    workspace/                     # Workspace。cwd
    session/                       # Session Workspace を重ねる先の空のディレクトリ
    .local/  .cache/               # Agent が入れた道具とキャッシュ
  kurumi.db                        # Session・Run・Message・Schedule・Occurrence の記録（SQLite、0600）。どこにも mount しない
  sessions/<Session の ID>/
    projects/                      # /cfg/projects に mount する。Claude Code が会話記録を projects/kurumi/ に書く
    workspace/                     # Session Workspace。~/session に mount する
  tmp/                             # Host の一時物。起動のたびに中を消す
    runs/<Run の ID>/              # Run ごとの /cfg。Run が終わると消す
      gateway/gateway.sock         # Credential Gateway の Unix ソケット（ディレクトリは 0700）。gateway/ を /run/kurumi に読み取り専用で mount する
```

## Codemode の Plugin

Agent は Bash から `codemode exec` で JavaScript を動かし、Plugin の Action を 1 つのコードで組み合わせて呼べる。Codemode はイメージに入れた `@shiftlabs/codemode` で、`codemode` は bun で動かす（イメージの `node` 20 の `fetch` は `HTTPS_PROXY` を読まず、外へ届かないため）。Plugin は Agent Sandbox の中でだけ動き、安全性の境界は今までどおり Agent Sandbox と Credential Gateway が持つ。

- Template が `plugin` を持つとき（今は `github` だけ）、Connection を足すときにその対応が Connection に写る。**既にある Connection は Plugin を持たない**（自動では書き込まない）。Codemode から使うには、Connection を消して足し直す。
- `kurumi` Plugin は Kurumi 自身の Plugin で、イメージの `/home/kurumi/.codemode/plugins/kurumi/`（repo の `packages/agent/images/agent-sandbox/codemode-plugins/kurumi/`）にある。Codemode はユーザーの Plugin のディレクトリ `~/.codemode/plugins/` の Plugin を、Connection の設定行も信頼の設定も無しで読み込むので、`kurumi` は Connection も偽の Credential も要らない。Agent Home は書き込める bind mount でイメージの中身を隠すため、`docker run` の `--mount type=image,...,image-subpath=` でこのディレクトリだけを読み取り専用で重ねる（HOME のほかは書き込める）。`operations.json` は `bun apps/host/src/kurumi-plugin.ts` で内部 API の定義から作り直し（`apps/host/src/kurumi-plugin.test.ts` が、内部 API の全 operation を覆っていることを確かめる）。Action の入力の形・説明は内部 API の定義の注釈が正本である。`access` は Agent への案内で、認可は今までどおり Credential Gateway と Host の内部 API が行う。
- Host は Run と Shell を始めるたびに、その Agent の Grant の写しから、Codemode の設定を `tmp/runs/<id>/codemode/config.json` に作る。Run には同じ写しから Action の案内も `tmp/runs/<id>/kurumi-actions.md` に作る。どちらもその Run と Shell だけのファイルで、Run の片付けでディレクトリごと消え、Host 全体で 1 組を書き換えることはしない。Codemode の設定はコンテナの `~/.codemode` と `/.codemode` に読み取り専用で mount する（Codemode は cwd から上へ最も近い `.codemode` を設定に使う。cwd が HOME の中なら `~/.codemode` が、外なら `/.codemode` が見つかる。Agent Home と Workspace には何も置かない）。設定の秘密は偽の値で、本物は Credential Gateway が付ける。Plugin を無効にした Grant は設定と案内に入らない。Action の案内は、Kurumi Instructions の読み取り専用の mount の中の `/etc/claude-code/.claude/rules/kurumi-actions.md`（空のファイル）に、Run だけが重ねる。使える Action（`kurumi` の Action と、Plugin を有効にした Grant の Plugin の Action）の名前・read か write か・説明と、`codemode exec` の使い方を書く。同梱の Plugin は Grant が名指ししたときだけ読み込まれるので、使えるかどうかは `usableActions`（`apps/host/src/codemode.ts`）が 1 か所で決める。Shell には `kurumi` Plugin も案内も渡さない。
- `kurumi action list`（Web は Actions）は、`kurumi-actions.md` と同じく、`kurumi` と、`--agent` で指した Agent（省くと Default Agent）の Grant の有効な Plugin の Action を出す。一覧はイメージの中の Plugin のコードから作り、Host が最初に必要になったときに 1 度だけ読んで覚える。Docker が使えないときは、一覧の操作とすべての Run（Message の処理）が `the Action list is unavailable: <原因>` で失敗し、Host API のほかの操作は影響を受けない。
- Credential Gateway の出来事（`sent`・`failed`・`refused`・`tunneled`）は通信の観測で、どの Action が動いたかも、外部サービスでの副作用の成否も保証しない。

## 1 回の Run

1. Host API の `POST /api/messages` を Kurumi のサービスが受け、その Agent の Grant の秘密と `denied-hosts` を読めるか確かめる。モデルの API（`api.anthropic.com:443`）の Grant が無いか、読めなければ、Message を保存せずに断る。
2. Message を `kurumi.db` に保存する。その Session で Run が動いていなければ、待ちの Message を古い順に全部入力に入れた Run を `running` で記録して、Message を応答する（保存した後に Run の記録に失敗したら、Message は断らず、待ちのまま応答する）。動いていて入力を受け付けていれば、Message をその Run の入力に渡し、`runs.sent` への追加も同じトランザクションで行う。入力を締め切った後か止めている最中なら、Message は待ちのまま、その Run が終わったら次の Run を始める要求だけをメモリに立てる。裏の fiber で残りを進める。
3. その Agent の Grant を 1 度だけ読み、その写しから Credential の表・Codemode の設定・Action の案内を作って、Run の一時ディレクトリに置く。Action の一覧は、イメージの中から Host が最初に必要になったときに 1 度だけ読んで覚える。
4. Credential Gateway を、Run の一時ディレクトリの `gateway/gateway.sock`（Unix ソケット）で待たせて起こす（`packages/credential-gateway`）。TCP の port では待たない。
5. Claude Agent SDK の `query()` が、Streaming Input の入力で CLI を Agent Sandbox のコンテナで動かす（`packages/agent/src/agent.ts`）。コンテナは `--network none` で、ソケットのある `gateway/` を `/run/kurumi` に読み取り専用で mount する（`packages/agent/src/sandbox.ts`）。コンテナの入口 `kurumi-entry` が `127.0.0.1:3128` で待ち、受けた接続を `/run/kurumi/gateway.sock` に流してから CLI を起こす。CLI・`git`・`curl` は `HTTPS_PROXY` でそこに繋ぐ。Gateway の出来事は Run に積む。
6. result を受けるたびに、`user_message_uuids`（無ければ `user_message_uuid`）に載った、その Run に渡した待ちの Message を返事済みにする更新と Reply の記録を 1 つのトランザクションで行う。当たる Message が 1 つも無い result（Claude Code が自分で始めたターンや、準備の失敗・異常終了の空の result）は、Reply にせず Run の記録に残し、入力も閉じない。Reply を記録したら、渡した Message のすべてに Reply が付き、Session に待ちの Message が無ければ、受け付けを止めて同じ同期の区間で入力を終える（通常の経路では `close()` を呼ばない）。CLI は入力の列を処理しきってから終わる。
7. 入力を終えた後に CLI が終わったら `succeeded`、利用者か Host が止めたら `interrupted`、それ以外（準備の失敗、締め切る前に CLI が終わった・落ちた）は `failed` で記録する。コンテナと Credential Gateway を消した後に、Reply が付かなかった Message を会話記録で照合し、読まれていないと確かめられたものは待ちに戻し、ほかは返事なしにする。入力を締め切った後に送られた Message が立てた次の Run の要求は、Run が終わると効き、利用者が止めると消える（止めている最中に送られた Message の要求だけが残る）。照合で待ちに戻った Message は、要求を立てない。

## 守っていること

- Host は `127.0.0.1` だけで待ち、Kurumi Home のトークンが無い要求を 403 で断る。Docker Desktop ではどのコンテナからも `host.docker.internal` でホストの `127.0.0.1` に届くため。
- Host は、自分の番地でない `Host` ヘッダー（DNS rebinding）と、許した Web の出自でない `Origin`（ほかのサイトのページ）の要求も 403 で断る。Web のサーバーはトークンを付けて中継するので、ほかのサイトのページはここで止める。Web のサーバーは、入場のトークンが無い要求と、自分の番地でない `Host` ヘッダーの要求を中継しない。コンテナからは Web のサーバーにも届き、ヘッダーも偽れるため。
- コンテナには本物の秘密を渡さない。CLI と `gh` には偽の値を渡し、Credential Gateway がクライアントの認証ヘッダーを本物の値に置き換える。
- コンテナは `--read-only`、`--cap-drop ALL`、`no-new-privileges`、ホストの利用者の uid で動く。`--network none` で loopback のほかにインターフェースを持たず、外の名前は引けない。外へ出る経路は、`/run/kurumi` に mount した Unix ソケットの先の Credential Gateway だけである。
- Credential Gateway は、プロキシの資格情報を持たない要求を `407` で断る。Grant のある Connection の宛先には Credential を付けて送り、ほかの宛先へは Credential を付けずに繋ぐ。Denied Host と内部の番地は `403` で断る。詳しくは次の節。
- 秘密は `connections.db` に AES-256-GCM で封をして置き、鍵は隣の `connections.key`（0600）に置く。
- SDK の `settingSources: ['user', 'project']` で、Claude Code は `/etc/claude-code`（Kurumi Instructions。読み取り専用で、Agent は書き換えられない）と、Agent Home の `~/CLAUDE.md` と `~/.claude/`（User Instructions。利用者と Agent が書き、すべての Session の以後の Run に効く。`~/.claude/` の設定・Skill・サブエージェントは `/cfg` の symlink から、`CLAUDE.md` と `rules/` は cwd から上へたどって）を標準の方法で読む。`local` は読まない。User Instructions を変えても、Grant・Denied Host・mount・Credential は変わらず、外への要求は Credential Gateway が判断する。`strictMcpConfig` で、MCP の設定は読ませない。会話記録の自動削除は Claude Code の標準に任せる。

## 公開の宛先と Denied Host

Credential Gateway は、Agent の Grant のある Connection の宛先への要求にだけ、Credential を付けて送る。ほかの宛先へは、Credential を付けずに、method と port を絞らず繋ぐ。`CONNECT` は中身を見ずに両方向へ流し（出来事は `tunneled`）、絶対形式の `http://` の要求は `proxy-authorization` などを消して送る（出来事は `connection` の無い `sent` か `failed`）。リダイレクトは追わず、3xx はそのまま Agent に返る。Agent が次に送る要求は、新しい要求として判断される。

例外は、Agent が Schedule を操作する宛先 `kurumi.internal:443`（`kurumi` Plugin の `fetch`）だけで、名前を引かずに Host の内部 API に繋ぎ、Run ごとの名札を付ける（Denied Host の判断は先に効く）。`http://kurumi.internal:443` の要求は名札が付かないので、内部 API が `403` で断る。

宛先の名前は 1 回の要求につき 1 回だけホストで引き、次の順に判断する。Grant のある Connection の宛先も同じ規則で検査する。

1. 名前が Denied Host なら `403`（理由 `denied-host`）。
2. 引いた番地の 1 つでも Internal Address なら `403`（理由 `internal-address`）。名前を引けなければ理由なしの `403`。
3. 検査した番地を、引いた順に試して繋ぐ。名前を引き直さない（DNS rebinding を避ける）。

Internal Address は、ホスト自身・LAN・loopback・link-local（メタデータの `169.254.169.254` を含む）・CGNAT（Tailscale を含む）・マルチキャスト・予約済みの番地と、IPv4 を運ぶ IPv6 の変換用の範囲、ホストのインターフェースが属する網である。`2130706433` や `[::ffff:127.0.0.1]` のような書き方の変種も、引いた番地で照らすので届かない。IPv6 の経路が無いホストでは、IPv6 の番地への接続が失敗して `502` になり、IPv4 も持つ宛先には IPv4 で届く。

### denied-hosts

Agent Sandbox から決して届いてほしくない宛先は、`${XDG_CONFIG_HOME:-~/.config}/kurumi/denied-hosts` に 1 行に 1 つ、手で書く。repo に書けない名前を、手元だけで断るためのファイルである。Kurumi Home に依らないので、本番の Host も開発の Host も、どの worktree も同じファイルを読む。

```text
# 前後の空白は除き、空の行と # で始まる行は読み飛ばす
internal.example.com
Other.Example.org.
[2001:db8::1]
```

- 名前はホスト名（英数字とハイフンを `.` で区切ったもの）か IP の literal。小文字にし、要求の名前の末尾の点を（いくつあっても）除いて照らすので、大文字小文字や末尾の点を変えた同じ名前も断る。
- ファイルは Run を始めるたびに読む。変更は Host を起こし直さずに次の Run から効く。
- 空のファイルは何も拒否しない。ファイルが無い・読めない・名前でない行があるときは、ファイルの場所（名前でない行なら行番号も）を付けて Run の開始を断る。拒否が効かないまま Agent を動かさないため。
- Kurumi からは編集できない（CLI・Web・Host API には編集の手段が無い）。手元のエディターで書く。

Denied Host が断る範囲は次のとおり。照らすのは要求が名指した名前だけである。

| 要求 | 断るか |
| --- | --- |
| その名前への `CONNECT`（どの port でも） | 断る |
| その名前の `http://` の URL（どの port、どの method でも） | 断る |
| 大文字小文字や末尾の点を変えた同じ名前 | 断る |
| その名前がGrant のある Connection の宛先のとき | 断る |
| 同じサーバーの IP の literal への要求 | 断らない |
| 同じサーバーに解決される別の名前（CNAME の別名など） | 断らない |
| サブドメイン | 断らない |
| 別の名前か番地への tunnel の中で、TLS の SNI か `Host` ヘッダーにその名前を書いた要求 | 断らない（中身を見ないため） |
| 別の名前への `http://` の要求で、`Host` ヘッダーにその名前を書いた要求 | 断らない |

名前を番地に引いて照らさないのは、CDN や共有のロードバランサーの番地を断ると、無関係な宛先まで断るためである。設定に従って決まった名前へ送る道具の通信は、名前で照らすだけで止まる。

### 残る危険

公開の宛先へ繋げるので、Agent は読めるデータ（作業ファイルと、Connection を通して取ったデータ）を公開の宛先へ送れる。取ってきたページの中の指示に Agent が従うと、この道が使われうる。Credential の値は Agent に渡らないので漏れない。この危険は受け入れている。ホストの公開 IP を経て、ルーターが折り返して LAN の機器に届く道も、Credential Gateway は自分の公開 IP を知らないので断れない。Claude Code の付随の通信（組織の管理された設定が配る送り先など）も、Denied Host に書かなければ届く。

## 作業ファイルを開くときの注意

作業ファイルはエージェントが書いたもので、信頼しない。コンテナが書いたファイルはホストでは利用者の持ち物に見えるので、git の `safe.directory` の検査が効かない。エージェントが `.git/config` に `core.fsmonitor` などを書いていると、ホストで `git status` を流しただけでそのコマンドがホストで動く。作業ファイルの repo は、`.git/config` を読んでから git を流す。

## 試験

```sh
sh scripts/check-test.sh                                          # docker の要らない試験（Host API と CLI は、偽の docker の中の偽の Claude Code CLI（`apps/host/src/testing/fake-cli.ts`）につないだ本物の Host を起こす）
KURUMI_DOCKER_CHECKS=1 bun test apps/host/src/isolation.test.ts   # 本物の Docker での隔離（Linux の CI の docker ジョブも同じ試験を流す）
sh scripts/check-isolation-mutations.sh                           # 隔離の不変条件をわざと壊し、isolation.test.ts が落ちることを確かめる（本物の Docker が要る）
CLAUDE_REAL_TOKEN=<sk-ant-oat…> bun test apps/cli/src/real.test.ts # CLI から Host を通した、本物の Claude Code での Message と Reply（GITHUB_REAL_PAT も付けると、github の Plugin で kurumi-sandbox の issue に comment を書く試験も流れる）
```
