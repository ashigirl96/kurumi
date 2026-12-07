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
- 停止: launchd は SIGTERM を送り、60 秒（`ExitTimeOut`）待つ。Host はその間に、走っている Run のコンテナ・中継・ネットワーク・Credential Gateway を消して終わる。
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

CLI と Web は同じ操作を持つ。

| 操作 | CLI | Web |
| --- | --- | --- |
| Host の状態 | `kurumi status` | Host |
| Connection の一覧・雛形 | `kurumi connection list`・`kurumi connection templates` | Connections |
| Connection を足す | `printf %s "$TOKEN" \| kurumi connection add anthropic [--name <名前>]` | Connections の add |
| Connection を消す | `kurumi connection remove <名前>` | Connections の remove |
| Action の一覧 | `kurumi action list` | Actions |
| Run を始める | `kurumi run start -c anthropic [-c github] [--workspace <Workspace>] [--detach] '<プロンプト>'` | Runs の start（Workspace を選ぶ） |
| Run の一覧・詳細 | `kurumi run list`・`kurumi run show <id>` | Runs |
| Run を止める | `kurumi run cancel <id>` | Runs の Run の詳細の stop |
| Workspace の一覧・詳細 | `kurumi workspace list`・`kurumi workspace show <id>` | Workspaces |
| Session をリセットする | `kurumi workspace reset <id>` | Workspaces の詳細の reset |
| Workspace を消す | `kurumi workspace remove <id>` | Workspaces の詳細の remove |
| Kurumi Instructions を読む | `kurumi instructions kurumi` | Kurumi Instructions |
| User Instructions の一覧・本文 | `kurumi instructions list`・`kurumi instructions show <path>` | User Instructions の Open |
| User Instructions を書く・消す | `kurumi instructions write <path> [--expect <hash>] < file`・`kurumi instructions remove <path> --expect <hash>` | User Instructions の Save・Create file・Delete |

- `connection list`・`connection templates` の行の末尾と、Web の Connections の表に、Connection が対応する Plugin が出る（無ければ `-`）。Run の詳細（`run show`、Web の Runs）には、その Run で使えた Plugin と、User Instructions の変更が出る。
- 秘密は CLI では標準入力、Web では入力欄から Host に渡す。Host はどの応答にも秘密を入れない。
- `run start` は Run が終わるまで待ち、返事を標準出力に、Credential Gateway が観測した `sent` と `tunneled` 以外の出来事（`failed`・`refused`）を標準エラーに出す。`--detach` は始めたらすぐ戻る。
- `--workspace` を付けると、その Workspace の有効な Session の続きとして Run が動き、Agent は前の Run の会話を覚えていて、前の Run のファイルを `/work` で読める。付けなければ新しい Workspace ができる。`run start` は標準エラーに Run・Workspace・Session の ID を出す。同じ Workspace で Run が動いている間は、次の Run が `workspace <id> is busy: run <id> is running` で断られる。
- `run cancel` は動いている Run を中断し、コンテナ・中継・ネットワーク・Credential Gateway を消してから、`interrupted`（`user`）になった Run を返す。終わった Run には何もしない。止めた後は、同じ Workspace で次の Run を始められ、Agent は止めた Run の会話の続きから、ツールの呼び出しが途中で終わったことを知って動く。
- `workspace show` は、有効な Session の ID、作業ファイルの置き場所（`files`）、動いている Run と、Session ごとにまとめた Run の一覧を出す。
- 前の Run のコンテナが残っている Workspace は、Host がそのコンテナを消せたと Docker で確かめるまで、次の Run を `workspace <id> is busy: the old agent sandbox is not confirmed gone; ...` で断る。`workspace remove` も同じく断る。消えた後に同じ操作を送り直せば受け付けられる。`workspace show` の `stale sandbox` が、残っているか（Docker に問い合わせられないときも `yes`）を出す。
- Workspace・Session・Run の記録は Kurumi Home に残り、Host を起こし直しても見られる。Host を止めると、走っている Run を中断し、コンテナ・中継・ネットワーク・Credential Gateway を消してから終わり、その Run は `interrupted`（`host`）になる。Host が落ちたときに動いていた Run も、次の起動で `interrupted`（`host`）になり、Tool Call と Credential Gateway の出来事は残らない。Host は Run を再実行しない。
- `workspace reset` は、作業ファイルと Run の記録を残したまま新しい Session に替え、`reset <Workspace>, session <新しい Session>` を出す。古い Session の会話記録は消え、次の Run の Agent は前の会話を覚えていない。Run が動いている間は断り、リセットしている間の Run の開始は `workspace <id> is busy: it is being reset` で断られる。
- `workspace remove` は、作業ファイル・会話記録・Run の記録を一緒に消す。Run が動いている間は断り、消している間の Run の開始とリセットは `workspace <id> is busy: it is being removed` で断られる。Agent が作業ファイルや会話記録の置き場に置いたシンボリックリンクは、リンクそのものだけを消し、リンクの先は消さない。Host が消す途中で落ちても、次の起動の後の Workspace は、全部残っているか、一覧に無いかのどちらかになる。
- 会話記録が消えたり壊れたりした Session の Run は、`the conversation transcript is lost` で始めずに失敗する。

```text
<Kurumi Home>/
  workspaces/<Workspace の ID>/
    workspace.json                 # 有効な Session の ID
    files/                         # /work に mount する
    sessions/<Session の ID>/projects/  # /cfg/projects に mount する。Claude Code が会話記録を書く
    runs/<Run の ID>.json          # Run の記録。どこにも mount しない
  tmp/                             # Host の一時物。起動のたびに中を消す
    runs/<Run の ID>/              # Run ごとの /cfg・/etc/claude-code・/.codemode・HOME。Run が終わると消す
  instructions/                    # User Instructions の正本。CLAUDE.md と skills/。どこにも mount しない
  runs/                            # 前の v2 の作業場所。Host は触れない
```

## Codemode の Plugin

Agent は Bash から `codemode exec` で JavaScript を動かし、Plugin の Action を 1 つのコードで組み合わせて呼べる。Codemode はイメージに入れた `@shiftlabs/codemode` で、`codemode` は bun で動かす（イメージの `node` 20 の `fetch` は `HTTPS_PROXY` を読まず、中継を通らないため）。Plugin は Agent Sandbox の中でだけ動き、安全性の境界は今までどおり Agent Sandbox と Credential Gateway が持つ。

- Template が `plugin` を持つとき（今は `github` だけ）、Connection を足すときにその対応が Connection に写る。**既にある Connection は Plugin を持たない**（自動では書き込まない）。Codemode から使うには、Connection を消して足し直す。
- Run の開始のたびに、Run で名指した Connection のうち Plugin を持つものから、Host が 2 つのファイルを作り直す。Codemode の設定は `<Kurumi Home>/tmp/runs/<id>/codemode/config.json` で、コンテナの `/.codemode` に読み取り専用で mount する（`/work` には何も置かない）。設定の秘密は偽の値で、本物は Credential Gateway が付ける。Agent への案内は `<Kurumi Home>/tmp/runs/<id>/managed/.claude/rules/kurumi-actions.md`（コンテナの `/etc/claude-code/.claude/rules/`、読み取り専用）で、使える Action の名前・read か write か・説明と、`codemode exec` の使い方を書く。
- `kurumi action list`（Web は Actions）は、Template が名指した Plugin の Action を出す。一覧はイメージの中の Plugin のコードから作り、Host が最初に必要になったときに 1 度だけ読んで覚える。Docker が使えないときは、一覧の操作と、Plugin を持つ Connection を名指した Run だけが `the Action list is unavailable: <原因>` で失敗し、Plugin を持たない Run と、ほかの操作は影響を受けない。
- Credential Gateway の出来事（`sent`・`failed`・`refused`・`tunneled`）は通信の観測で、どの Action が動いたかも、外部サービスでの副作用の成否も保証しない。

## 1 回の Run

1. Host API の `POST /api/runs` を Kurumi のサービスが受け、名指した Connection の秘密を保管から読む。モデルの API の Connection が無ければ断る。
2. Run を `running` で記録して応答し、裏の fiber で残りを進める。
3. Kurumi Instructions と Codemode の設定・Action の案内を作り、User Instructions を `/cfg` に写す。Action の一覧は、Plugin を持つ Connection を名指したときだけ読む（名指さない Run は connections が空で、案内は Action が無いと書く）。
4. Credential Gateway を `127.0.0.1` の空いている port で起こす（`packages/credential-gateway`）。
5. `--internal` のネットワークと、秘密を持たない中継を作る（`packages/agent/src/sandbox.ts`）。
6. Claude Agent SDK の `query()` が、CLI をそのネットワークのコンテナで動かす（`packages/agent/src/agent.ts`）。Gateway の出来事は Run に積む。
7. 終わったら、コンテナ・中継・ネットワーク・Credential Gateway を消し、消せたと確かめてから User Instructions を反映し、結果を `succeeded` か `failed` で記録する。

## 守っていること

- Host は `127.0.0.1` だけで待ち、Kurumi Home のトークンが無い要求を 403 で断る。Docker Desktop ではどのコンテナからも `host.docker.internal` でホストの `127.0.0.1` に届くため。
- Host は、自分の番地でない `Host` ヘッダー（DNS rebinding）と、許した Web の出自でない `Origin`（ほかのサイトのページ）の要求も 403 で断る。Web のサーバーはトークンを付けて中継するので、ほかのサイトのページはここで止める。Web のサーバーは、入場のトークンが無い要求と、自分の番地でない `Host` ヘッダーの要求を中継しない。コンテナからは Web のサーバーにも届き、ヘッダーも偽れるため。
- コンテナには本物の秘密を渡さない。CLI と `gh` には偽の値を渡し、Credential Gateway がクライアントの認証ヘッダーを本物の値に置き換える。
- コンテナは `--read-only`、`--cap-drop ALL`、`no-new-privileges`、ホストの利用者の uid で動く。外の名前は引けず、外へ出る経路は中継と Credential Gateway だけである。
- Credential Gateway は、プロキシの資格情報を持たない要求を `407` で断る。Run で名指した Connection の宛先には Credential を付けて送り、ほかの宛先へは Credential を付けずに繋ぐ。Denied Host と内部の番地は `403` で断る。詳しくは次の節。
- 秘密は `connections.db` に AES-256-GCM で封をして置き、鍵は隣の `connections.key`（0600）に置く。
- SDK の `settingSources: ['user']` は Run の設定のディレクトリ（`/cfg`）の `CLAUDE.md` や `skills/` などを読み、`/etc/claude-code` を管理者の範囲として読む。エージェントが `/cfg` を書き換えても効くのはコンテナの中だけで、外への要求は Credential Gateway が判断する。`strictMcpConfig` で、MCP の設定は読ませない。

## Kurumi Instructions と User Instructions

Agent が読む指示は、持ち主で 2 つに分かれる。

| | 場所（Agent Sandbox の中） | 正本 | Agent は |
| --- | --- | --- | --- |
| Kurumi Instructions | `/etc/claude-code`（読み取り専用） | repo の `apps/host/kurumi-instructions/`（`CLAUDE.md` と `skills/`）。Run ごとに Host が `<Kurumi Home>/tmp/runs/<id>/managed/` に写す。Action の案内もここに置く | 読むだけ |
| User Instructions | `/cfg/CLAUDE.md`・`/cfg/skills/` | `<Kurumi Home>/instructions/` | 読んで、書き換えられる |

- User Instructions は全 Workspace の Run に効く。Run の始めに正本を `/cfg` に写し、Run が終わって Agent Sandbox を消したと Docker で確かめられた後に、`/cfg` の変更を正本に反映する。成功・失敗・中断のどれで終わった Run でも反映する。Host が落ちた Run は反映しない。
- 反映は、ファイルごとに、正本が Run の始めと同じときだけ行う。Run の間に CLI・エディタ・ほかの Run で変わっていたファイルは、反映せずに `conflict` として Run の記録（`run show` の `userInstructions`）に残す。
- 変更が効くのは次の Run から。同じ Session を続けた Run でも効く。同時に動いている別の Run の変更は、その Run が終わるまで見えない。
- 上限は、1 ファイル 256 KiB、200 件（ファイルとディレクトリ）、合計 4 MiB、深さ 6。1 ファイルの大きさと深さを超えたものはそのファイルだけを `rejected` にし、件数か合計を超えた Run は何も反映しない（`notReflected`）。正本が上限を超えている間は、Run を始められない。
- symlink・FIFO など通常のファイルでないものは扱わず、`rejected` にする。`instructions/` そのものが symlink のときも扱わず、Run は User Instructions を写さずに始まる。読むのは `CLAUDE.md` と `skills/<名前>/...`（名前は小文字・数字・ハイフンで 64 文字まで）だけで、`settings.json` や hook は読まない。
- Agent Sandbox を消せたと確かめられなかった Run は、`/cfg` を読まずに `notReflected`（`sandboxNotRemoved`）にする。
- `<Kurumi Home>/instructions/` はエディタで直接直してよい。次の Run から効く。Host の書き込みは 1 ファイルずつの atomic rename で、途中で落ちても巻き戻さない。
- CLI は `kurumi instructions list` が `<hash>\t<size>\t<path>` を出し、`show <path>` が本文（hash は標準エラー）を出す。`write <path> --expect <hash>` は標準入力の本文で書き、`--expect` を省くと新しいファイルとして書く（既にあれば断る）。`remove <path> --expect <hash>` で消す。hash が古いと `read it again` と出して 1 で終わる。

## 公開の宛先と Denied Host

Credential Gateway は、Run で名指した Connection の宛先への要求にだけ、Credential を付けて送る。ほかの宛先へは、Credential を付けずに、method と port を絞らず繋ぐ。`CONNECT` は中身を見ずに両方向へ流し（出来事は `tunneled`）、絶対形式の `http://` の要求は `proxy-authorization` などを消して送る（出来事は `connection` の無い `sent` か `failed`）。リダイレクトは追わず、3xx はそのまま Agent に返る。Agent が次に送る要求は、新しい要求として判断される。

宛先の名前は 1 回の要求につき 1 回だけホストで引き、次の順に判断する。Run の Connection の宛先も同じ規則で検査する。

1. 名前が Denied Host なら `403`（理由 `denied-host`）。
2. 引いた番地の 1 つでも Internal Address なら `403`（理由 `internal-address`）。名前を引けなければ理由なしの `403`。
3. 検査した番地を、引いた順に試して繋ぐ。名前を引き直さない（DNS rebinding を避ける）。

Internal Address は、ホスト自身・LAN・loopback・link-local（メタデータの `169.254.169.254` を含む）・CGNAT（Tailscale を含む）・マルチキャスト・予約済みの番地と、IPv4 を運ぶ IPv6 の変換用の範囲、ホストのインターフェースが属する網である。`2130706433` や `[::ffff:127.0.0.1]` のような書き方の変種も、引いた番地で照らすので届かない。IPv6 の経路が無いホストでは、IPv6 の番地への接続が失敗して `502` になり、IPv4 も持つ宛先には IPv4 で届く。

### denied-hosts

Agent Sandbox から決して届いてほしくない宛先は、`<Kurumi Home>/denied-hosts` に 1 行に 1 つ書く。repo に書けない名前を、手元だけで断るためのファイルである。

```text
# 前後の空白は除き、空の行と # で始まる行は読み飛ばす
internal.example.com
Other.Example.org.
[2001:db8::1]
```

- 名前はホスト名（英数字とハイフンを `.` で区切ったもの）か IP の literal。小文字にし、要求の名前の末尾の点を（いくつあっても）除いて照らすので、大文字小文字や末尾の点を変えた同じ名前も断る。
- ファイルは Run を始めるたびに読む。変更は Host を起こし直さずに次の Run から効く。
- ファイルが無ければ何も断らずに Run が始まる。読めないファイルや、名前でない行があるときは、ファイルの場所と行番号を付けて Run の開始を断る。拒否が効かないまま Agent を動かさないため。
- 手でファイルを書いてもよいし、CLI と Web から編集してもよい。どちらもこのファイルが唯一の置き場で、CLI と Web の編集は、コメントと空行を含むほかの行をそのまま残す。ファイルに名前でない行があると、CLI と Web の操作もその行番号付きで断る。

```sh
kurumi denied-host list
kurumi denied-host add internal.example.com
kurumi denied-host replace internal.example.com other.example.org
kurumi denied-host remove other.example.org
```

  `add` は同じ名前（大文字小文字や末尾の点を除いて同じもの）が既にあれば何もしない。`replace` は一致した行をその場で書き換え、一致する行が無ければ断る。`remove` は一致する行を全部消し、無ければ何もしない。Web は Denied Hosts タブで同じ操作ができる。

Denied Host が断る範囲は次のとおり。照らすのは要求が名指した名前だけである。

| 要求 | 断るか |
| --- | --- |
| その名前への `CONNECT`（どの port でも） | 断る |
| その名前の `http://` の URL（どの port、どの method でも） | 断る |
| 大文字小文字や末尾の点を変えた同じ名前 | 断る |
| その名前が Run の Connection の宛先のとき | 断る |
| 同じサーバーの IP の literal への要求 | 断らない |
| 同じサーバーに解決される別の名前（CNAME の別名など） | 断らない |
| サブドメイン | 断らない |
| 別の名前か番地への tunnel の中で、TLS の SNI か `Host` ヘッダーにその名前を書いた要求 | 断らない（中身を見ないため） |
| 別の名前への `http://` の要求で、`Host` ヘッダーにその名前を書いた要求 | 断らない |

名前を番地に引いて照らさないのは、CDN や共有のロードバランサーの番地を断ると、無関係な宛先まで断るためである。設定に従って決まった名前へ送る道具の通信は、名前で照らすだけで止まる。

### 残る危険

公開の宛先へ繋げるので、Agent は読めるデータ（Workspace のファイルと、Connection を通して取ったデータ）を公開の宛先へ送れる。取ってきたページの中の指示に Agent が従うと、この道が使われうる。Credential の値は Agent に渡らないので漏れない。この危険は受け入れている。ホストの公開 IP を経て、ルーターが折り返して LAN の機器に届く道も、Credential Gateway は自分の公開 IP を知らないので断れない。Claude Code の付随の通信（組織の管理された設定が配る送り先など）も、Denied Host に書かなければ届く。

## 作業場所を開くときの注意

作業場所の中身はエージェントが書いたもので、信頼しない。コンテナが書いたファイルはホストでは利用者の持ち物に見えるので、git の `safe.directory` の検査が効かない。エージェントが `.git/config` に `core.fsmonitor` などを書いていると、ホストで `git status` を流しただけでそのコマンドがホストで動く。作業場所の repo は、`.git/config` を読んでから git を流す。

## 試験

```sh
sh scripts/check-test.sh                                          # docker の要らない試験（Host API と CLI は本物の Host を起こす）
KURUMI_DOCKER_CHECKS=1 bun test apps/host/src/isolation.test.ts   # 本物の Docker での隔離
CLAUDE_REAL_TOKEN=<sk-ant-oat…> bun test apps/cli/src/real.test.ts # CLI から Host を通した、本物の Claude Code での 1 回の Run（GITHUB_REAL_PAT も付けると、github の Plugin で kurumi-sandbox の issue に comment を書く試験も流れる）
```
