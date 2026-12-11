# Kurumi

1 人の利用者のために、エージェントを隔離された環境で動かし、外部サービスへの通信を資格情報ごと Kurumi が受け持つ、個人用のエージェント基盤。

## 実行

**Host（ホスト）**:
利用者の Mac で動く、Kurumi の唯一の実行主体のサーバー。Agent の管理、Connection と Grant の保管、Schedule と Occurrence の記録、Run の実行と状態、Credential Gateway と Agent Sandbox を持つ。Run と Shell ごとに Credential Gateway と Agent Sandbox を作り、終わったら消す。
_Avoid_: backend、daemon

**Host API（Host の API）**:
CLI と Web が Host を操作し状態を読むための、ただ 1 つの操作の契約。操作の名前・入力・出力・エラーを型で決め、CLI と Web は同じ定義から作ったクライアントで呼ぶ。秘密を応答に入れない。
_Avoid_: backend API、REST API

**Internal API（内部 API）**:
Agent が Run の中から Host の操作を呼ぶための、Host API とは別の操作の契約。Schedule の操作と Remark を出す操作を持ち、Schedule の操作の定義は Host API と同じものを使う。Schedule の操作は、名札の Agent の Schedule だけに効き、ほかの Agent の Schedule は無いものとして扱う。Agent・Connection・Grant の操作は持たない。Agent は Codemode の `kurumi` Plugin から `kurumi.internal` に送り、Credential Gateway がそれを Host に繋いで、Run ごとの名札を付ける。Agent が付けた名札は上書きされる。名札は、その Run の Agent Sandbox が動いている間だけ有効で、Host は名札から、どの Run とどの Session とどの Agent の要求かと、許す操作の一覧を知る。許す操作は、Run を始めたときに、その Run が処理する Request の送り手から決まる。利用者の Request を処理する Run には Schedule のすべての操作と Remark を、Occurrence の Run には Schedule を見ることと Remark だけを許す。一覧に無い操作は、どの Run にも許さない。Shell の Agent Sandbox には名札を付けず、Credential Gateway が Internal API への要求を断る。
_Avoid_: agent API、private API

**CLI（コマンドライン）**:
Host API を呼ぶ端末の入口。引数と標準入出力だけを受け持ち、ドメインの処理も状態も持たない。
_Avoid_: client、tool

**Web（ウェブ画面）**:
Host API を呼ぶ、開発者が Host の状態を見て操作する画面。Shell を除き、CLI でできる操作と確認はここでもできる。ドメインの処理も状態も持たない。
_Avoid_: dashboard、frontend、UI

**Session（セッション）**:
1 つの Agent との 1 つの会話。作ったときに属する Agent は変わらず、Run・Request・Reply・Remark の Agent は Session から決まる。Run をまたいで会話の文脈を引き継ぎ、ほかの Session の会話は見えない。Session を指定せずに Request を送ったとき（指定した Agent か Default Agent の Session）と、Occurrence が Run を始めるとき（Schedule の Agent の Session）に新しい Session ができ、利用者が消すまで残る。消すと、その Message と Run の記録と、Session Workspace が消える。Agent に渡す会話の文脈は Claude Agent SDK の Session の会話記録だけで、Kurumi は文脈を独自に組み立てない。Message の記録は、表示とキューのためにある。
_Avoid_: conversation、thread、chat、turn

**Run（実行）**:
1 つの Session の中で、1 つの Agent Sandbox の寿命の間に、エージェントが Session の利用者の Request を 1 つ以上、または 1 つの Occurrence の Request を処理する 1 回。利用者の Request を処理する Run は、動いている間に Session に届いた利用者の Request も処理する。Occurrence の Run は、その Request だけを処理し、動いている間に届いた利用者の Request は引き受けず、終わった後の次の Run に回す。状態は実行中・成功・失敗・中断のいずれかで、Run の終わり方を表す。成功は、その Run が引き受けた Request のすべてに Reply が付いて終わったときで、次の Run に持ち越す Request は数えない。失敗は、準備で止まったか Agent が途中で落ちたとき、中断は利用者が止めたか（利用者が Grant を外すなどして権限を取り上げたときを含む）Host が止まったときである。止めるのは Run であり、まだ処理していない Request は取り消さず、次の Run が処理する。同じ Session で同時に動く Run は 1 つまでで、異なる Session の Run は並行に動く。その Session を指定した Shell が開いている間は、その Session で Run を始めない。中断・失敗した Run を自動で再実行しない。Run を始めるきっかけは、利用者の Request の受け付けと、Run を始める Occurrence だけである。止めている最中に受け付けた Request は、止め終わってから次の Run で処理する。止まった後と Host の起動の後に、そのどちらも無しで Run を始めない。
_Avoid_: turn、job

**Shell（シェル）**:
利用者が CLI から 1 つの Agent を選んで Agent Sandbox に入り、対話のシェルで直に操作する 1 回。Session を指定すると、その Session の Agent になる。Agent として動くものは伴わない。Shell 自身の永続の記録を持たず、Run も Message も作らない。Host のログと、Agent Home・Workspace・Session Workspace への変更は残る。Credential Gateway は、その Agent の Run と同じ Grant の Connection を使い、Internal API は使えない。Session を指定すると、その Session の Session Workspace も見える。その Session で Run が動いているか次の Run が決まっているとき、または別の Shell が開いているときは開けない。開いている間は、その Session で Run を始めず、利用者の Request を受け付けず、Session を消さない。Session を指定しない Shell は、その Agent の Agent Home を見て、どの Run と Shell とも同時に動く。シェルを抜けたとき、CLI との接続が切れたとき、Host が止まったときに終わり、Agent Sandbox ごと消える。
_Avoid_: terminal、console、exec、debug session

**Run Phase（Run の段階）**:
実行中の Run が、届いた利用者の Request をどう扱うかを決める段階。受け付け中（Accepting）・依頼の処理中（Prompted）・締め切り後（Closing）・停止中（Stopping）のいずれかである。利用者の Request を処理する Run は受け付け中で、Occurrence の Run は依頼の処理中で始まる。受け付け中の Run だけが、届いた利用者の Request を引き受ける。受け付け中の Run は、引き受けた Request のすべてに Reply が付き Session に待ちの Request が無くなったとき、依頼の処理中の Run は Occurrence の Request に Reply が付いたときに、締め切り後になって入力を終える。利用者か Host が止めると、どの段階からでも停止中になる。引き受けなかった Request は待ちのまま、Run が終わった後の次の Run に回す。止めると、停止中になる前に回した分の次の Run は始めない。Run が終わったときの段階が、Run の状態を決める。締め切り後なら成功、停止中なら中断、それ以外なら失敗である。段階は Host のメモリにだけあり、記録せず、Host API にも出さない。
_Avoid_: status、state

**Message（メッセージ）**:
Session の会話を形づくる 1 つの項目。Request・Reply・Remark のいずれかで、ほかの種類は無い。Session の中では Host が記録した順に並ぶ。この順は、Agent が実際に読んだ順でも、どの Reply がどの Request に答えたかでもない。送り手は、利用者が Web・CLI から送ったか、Occurrence が書いたか、Agent が Run の中から出したかで決まり、Message の中身では決まらない。Run・Occurrence・Tool Call のような実行の事実は Message にしない。
_Avoid_: event、entry、item、turn

**Request（依頼）**:
Agent に処理を求める Message。利用者が Web・CLI などから Session に送るか、Run を始める Occurrence が新しい Session に書く。Occurrence の Request は、Schedule が消えた後も、どの Schedule のどの予定の時刻からの依頼かを持ち続ける。Host が保存してから受け付けたと返し、届いた順に処理する。その Session を指定した Shell が開いている間は、利用者の Request を受け付けない。利用者の Request は、利用者の Request を処理する Run が動いていればその Run が、Run が無いか Occurrence の Run が動いていれば、その後の新しい Run が処理する。状態は、まだどの Run にも渡していない待ち、動いている Run に渡したがまだ Reply が無い処理中、Reply が付いた返事済み、渡した Run が Reply を出さずに終わり Agent が読んだかもしれない返事なしのいずれかである。処理中は Agent が読んだことではなく、Run に渡したことを指す。Reply を出さずに終わった Run に渡した利用者の Request は、Agent が読んでいないと分かれば待ちに戻り、そうでなければ返事なしになって、次の Run に渡し直さない。Occurrence の Request は、その Occurrence の Run だけが処理し、その Run が Reply を出さずに終わると、Agent が読んだかにかかわらず返事なしになる。
_Avoid_: prompt、input、instruction、command

**Reply（返事）**:
Agent が 1 つ以上の Request に答えて出す Message で、その Request の処理が終わったことを表す。動いている Run に途中で届いた Request は、処理中の Request と同じ Reply で答えられることがある。1 つの Request に答える Reply は多くて 1 つで、Reply は答える Request より後に記録される。どの Request に答えたかは、Agent が書く中身ではなく、Agent が処理を終えたことから Host が決める。Agent が処理を終えても、答えた Request が無ければ Reply にせず、その結果は Run の記録に残す。Reply は成功か失敗かを自分で持ち、成功した Run の中にも失敗の Reply がありうる。
_Avoid_: result、response、answer、final answer

**Remark（途中の発言）**:
Agent が Run の中で、任意のときに利用者に向けて出す Message。どの Request にも答えず、Request の処理が終わったことを表さない。それを出した Run と、その Run の Session に属し、Agent は届け先を選べない。Host が記録したときに出したことになり、利用者に届いたかは含まない。Agent が Run の中で書く文のうち、Remark になるのは Agent が Remark を出す操作を呼んだものだけである。
_Avoid_: progress、update、notification、interim reply

**Schedule（予定）**:
決めた時刻に、1 つの Agent の Run を始めるための、時刻の規則、依頼の文、遅れの上限の組。属する Agent は変わらない。時刻の規則は、一度限りの日時（Once）、cron の式（Cron）、起点の日からの日数か週数の間隔（Every）のいずれかである。遅れの上限の既定は、一度限りで 24 時間、繰り返しで 1 時間である。利用者は Web と CLI から、Agent は Run の中から Codemode の `kurumi` Plugin を通して自分の Schedule だけを、登録・変更・一時停止・再開・削除をする。Agent が Run の中で登録した Schedule は、その Agent に属する。Occurrence の Run の Agent は、自分の Schedule を見られるが変えられない。正本は Host が持つ。登録・再開・時刻の規則の変更より前の時刻では、Run を始めない。一度限りの Schedule は、Occurrence を 1 つ記録したら終わる。
_Avoid_: job、cron、routine、task

**Occurrence（予定の回）**:
1 つの Schedule の、1 つの予定の時刻を処理した結果の記録。Run を始めたか、理由を付けて見送ったかのどちらかで、結果が決まったときに 1 度だけ書く。見送る理由は、遅れの上限を過ぎた、同じ Schedule の前の Occurrence の Run がまだ動いている、のどちらかである。同じ Schedule の同じ時刻の Occurrence は 1 つまでで、過ぎた予定の時刻が複数あっても、最新の 1 つだけを処理する。Run を始める Occurrence は、Schedule の Agent の新しい Session を作り、Schedule の依頼の文を Request として書き、その Request だけを処理する Run を始める。その Run が中断・失敗しても、やり直さない。
_Avoid_: execution、fire、tick、job run

**Agent（エージェント）**:
利用者が作って管理する、情報・実行環境・権限の隔離の単位で、Run の中で Request を処理して Reply と Remark を出す主体でもある。Agent Home、Session、Schedule、Grant を持ち、その Agent の Run と Shell は、その Agent の持ち物と Grant の Connection だけを使う。同じ Agent の Session は Agent Home と Workspace を共有するので、見せてよい相手が違う会話は別の Agent に分ける。利用者は名前で指し、名前は変えない。消すと、その Agent の Agent Home・Session・Schedule・Grant も消え、消し終わるまで同じ名前の Agent は作れない。消した Agent と同じ名前で作った Agent は別の Agent であり、消した Agent の Agent Sandbox は、後から起動しても後片付けされても、新しい Agent の持ち物に届かない。その Agent の Run か Shell が動いている間と、Default Agent である間は消せない。Run の中では Agent Sandbox の Claude Code CLI として動き、Claude Agent SDK はホストに残る。
_Avoid_: bot、profile、persona

**Default Agent（既定の Agent）**:
CLI と Web からの操作で Agent を指定しないときに使う、Host が決める 1 つの Agent。利用者が別の Agent に替えられ、名前に特別な意味は無い。外部からの受信には使わない。
_Avoid_: main agent、primary agent

**Tool Call（ツール呼び出し）**:
Run の中で Agent が Claude Code のツール（Bash・Read など）を 1 回呼んだこと。名前・入力・結果・失敗を、Claude Agent SDK のメッセージから Host が上限付きで記録し、Run と同じ寿命で持つ。Agent が中身を左右できるので、監査の記録には使わない。`codemode exec` も Bash の Tool Call として見える。
_Avoid_: Action、tool use、audit log

**Agent Sandbox（エージェントの実行環境）**:
Run か Shell ごとに作る、隔離された環境。その Run か Shell の Agent の持ち物だけを見せる。Run ではエージェントの CLI とモデルが書いたコードが、Shell では利用者のシェルが動く。ネットワークのインターフェースは loopback だけで、Credential を持たず、外への通信はすべて、Host が mount した Unix ソケットを経て Credential Gateway を通る。
_Avoid_: container、agent container

**Agent Home（エージェントのホーム）**:
1 つの Agent の HOME で、その Agent 自身の環境を置く、その Agent のすべての Session で共通の永続の置き場。ほかの Agent の Run と Shell からは見えない。User Instructions、Agent と利用者が入れた道具、その設定とキャッシュを持ち、Run と Agent Sandbox が終わっても残る。作業のファイルは置かず、Workspace を中に持ち、Run と、Session を指定した Shell の間は、その Session の Session Workspace を中に見せる。Claude Code の会話記録と実行時の状態は持たない。
_Avoid_: home directory、profile、agent dir

**Workspace（作業場所）**:
Agent Home の中の、その Agent のすべての Session で共通の作業の置き場で、Agent の Run の cwd。Session をまたいで残す成果物や repo を置き、同じ Agent の別の Session の Run と Shell が同時に読み書きすることがある。かつての、ID を持ち Session ごとに選んだ Workspace とは別のものである。
_Avoid_: work dir、shared folder、project

**Session Workspace（Session の作業場所）**:
1 つの Session だけの作業の置き場。その Session の Run と、その Session を指定した Shell だけに見え、Run をまたいで残り、Session を消すと一緒に消える。調べるための clone や途中の成果物を置く。
_Avoid_: scratch、session dir、temp

## 境界

**Connection（接続）**:
1 つの外部サービスとの繋がり。Credential と、それを送ってよい宛先と付け方を持ち、多くて 1 つの Plugin に対応する。Host が Kurumi Home ごとに保管し、Agent は Grant のある Connection だけを使う。Connection 自体に有効・無効は無く、どの Agent にも Grant の無い Connection も保管してよい。同じ宛先を持つ Connection を複数保管してよい。Run ごとに選ぶことはしない。
_Avoid_: integration、account、link

**Grant（付与）**:
1 つの Agent に 1 つの Connection の利用を許す関係で、その Connection の Plugin をその Agent に提供するか（有効か無効か）を持つ。Agent が Connection を使ってよいかの正本は、Grant の有無だけである。新しい Agent は Grant を持たない。1 つの Connection に複数の Agent の Grant があってよく、1 つの Agent の Grant の中で、宛先は多くて 1 つの Connection に属する。Plugin が無効でも、Credential Gateway は Grant のある Connection の宛先への要求に Credential を付ける。Grant を外すか、Connection を消すか、Connection の Credential を差し替えると、その Grant を持つ Agent の、準備中を含むすべての Run と Shell の Credential Gateway を止める。Credential Gateway を止め終えた時点で、その操作は終わり、取り上げた権限は使えなくなる。Run と Shell の停止と Agent Sandbox の後片付けはその後も続き、その成否は取り消しに影響しない。新しい Grant と Plugin の有効・無効の変更は、次に始める Run と Shell から効く。
_Avoid_: Assignment、permission、enable、binding

**Credential（資格情報）**:
Connection が持つ、外部サービスに自分を証明するための秘密の値。Kurumi Home に封をして置き、Credential Gateway だけが要求に付ける。
_Avoid_: secret、token、key

**Template（雛形）**:
Connection を足すときに宛先と付け方、対応する Plugin を写す、同梱のデータ。Connection は足した後、雛形と結び付かない。
_Avoid_: candidate、preset

**Credential Gateway（資格情報ゲートウェイ）**:
エージェントの外への通信をすべて受けるもの。その Agent の Grant のある Connection の宛先への要求には、Credential を付けて送る。ほかの宛先へは、Credential を付けずに、中身を見ないまま繋ぐ。method と port では絞らない。Denied Host と、名前を引いた番地に Internal Address を含む宛先と、プロキシの資格情報を持たない要求は断る。Agent Sandbox ごとに 1 つ作る。
_Avoid_: proxy、vault

**Internal Address（内部の番地）**:
公開されていない番地。ホスト自身、LAN、loopback、link-local、CGNAT（Tailscale を含む）、マルチキャスト、予約済みの番地と、ホストのインターフェースが属する網の番地を指す。Credential Gateway は宛先の名前をホストで引き、引いた番地の 1 つでもこれに当たれば断る。当たらなければ、検査した番地に繋ぎ、名前を引き直さない。
_Avoid_: private IP、local address

**Denied Host（拒否する宛先）**:
Connection の有無、method、port にかかわらず、Credential Gateway が断る宛先の名前。利用者が `~/.config/kurumi/denied-hosts`（`XDG_CONFIG_HOME` があればその下）に 1 行に 1 つ手で書き、Run を始めるたびに読む。Kurumi Home に依らず、その機械のすべての Host が同じファイル を共有する。ファイルが無い・読めない・不正な行があるときは、Run の開始を断る。空のファイル は何も拒否しない。要求が名指した名前とだけ完全に一致で照らすので、同じサーバーへ番地や別の名前で届く要求と、サブドメインは断らない。
_Avoid_: blocklist、denylist

**Policy（ポリシー）**:
Run の文脈に応じて、ある Connection への要求を Credential Gateway が追加で断る規則。Connection と Credential の権限で足りないときだけ置く。
_Avoid_: rule、permission、ACL

## 機能

**Codemode（コードモード）**:
Agent が Agent Sandbox の中で JavaScript を書いて動かし、Plugin の Action を 1 つのコードで組み合わせて呼ぶ仕組み。Kurumi が作ったものではなく、Agent Sandbox のイメージに入れた外部の部品で、Agent は Bash から `codemode exec` で呼ぶ。Kurumi 自身の Plugin（`kurumi`）と、その Agent の Grant で有効な Plugin だけを読み込む。Shell では `kurumi` Plugin を読み込まない。設定は Host が Run と Shell ごとに、始めたときの Grant から作り、Credential の代わりに偽の値を持つ。Codemode は認可をせず、Action が外部へ送る要求に Credential を付けるか断るかは Credential Gateway が決める。
_Avoid_: MCP、tool server、script runner

**Action（アクション）**:
Agent がコードから呼び出せる、名前付きの操作。名前・説明・入力の形・読み書きの別を持つ。
_Avoid_: tool、command、operation

**Plugin（プラグイン）**:
関連する Action をまとめ、Codemode に提供するもの。Connection に対応する Plugin は、Agent の Grant で有効なときだけ、その Agent の Codemode の設定と Kurumi Instructions の Action の案内に入る。有効か無効かの正本は Grant にある。Plugin を無効にするのはアクセス制御ではなく、Agent に渡す操作の手段を選ぶことで、Agent は同じ宛先へ `gh` や `git` などで Credential 付きの要求を送れる。
_Avoid_: connector、integration、extension

## 指示

**Kurumi Instructions（Kurumi の指示）**:
Kurumi が提供し、Agent が Run の始めに読む指示・rules・Skill。正本は Kurumi のソースにあり、Host が起動のたびに Kurumi Home の写しを置き換える。Kurumi 自身の Plugin（`kurumi`）と、その Agent の Grant で有効な Plugin から、Host が Run ごとに始めたときの Grant で作る、Codemode の Action の案内を含む。Agent からは書き換えられず、利用者が Kurumi Home の写しを直しても、Host の次の起動で戻る。
_Avoid_: system prompt、built-in rules、managed instructions

**User Instructions（利用者の指示）**:
Agent Home の `CLAUDE.md` と `.claude/`（指示・rules・Skill・サブエージェント・設定）。利用者とその Agent が書き、Agent が Run の始めに読み、その Agent のすべての Session の Run に効く。Kurumi は中身を扱わず、変更を記録しない。Workspace と Session Workspace の下の repo が持つ指示は、その repo のものであり、User Instructions に含めない。
_Avoid_: memory、profile、persona、custom instructions

## 運用

**Kurumi Home（Kurumi ホーム）**:
Host が使う置き場所。Connection と Grant の保管、CA、Kurumi Instructions の写し、Agent ごとの Agent Home、Session と Session Workspace を持つ。既定は `~/.kurumi` で、`KURUMI_HOME` で変える。
_Avoid_: data dir、environment、profile
