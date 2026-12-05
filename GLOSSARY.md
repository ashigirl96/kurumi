# Kurumi

1 人の利用者のために、チャットから届いた依頼を隔離された環境のエージェントに処理させ、結果を返す個人用のエージェント基盤。

## エージェントと会話

**Agent（エージェント）**:
指示と権限をひと組にした、依頼を処理する主体で、情報と権限を共有し隔離する単位。
1 つの Kurumi Home に属し、自分の作業場所、記憶、使ってよい Connection を決める Assignment、Egress Policy を持つ。
_Avoid_: agent group、bot

**Channel（チャンネル）**:
1 つのエージェントに属する、チャットサービスとの窓口 1 つ。Slack では 1 つの app に当たる。
_Avoid_: adapter、platform

**Conversation（会話）**:
チャンネル上の 1 つの時系列のやり取りの場で、Session を同時に最大 1 つ持つ。DM の本流、チャットの部屋、スレッドのそれぞれが 1 つの会話に当たる。
_Avoid_: messaging group、chat、room

**Parent Conversation（親の会話）**:
スレッドではない会話。チャットサービスの DM や部屋そのものに当たり、そこから分かれたスレッドを持つ。
_Avoid_: root、top-level

**Thread（スレッド）**:
親の会話の 1 つのメッセージから分かれた会話。スレッドの中にさらにスレッドを作れるかは、チャットサービスによる。
_Avoid_: child conversation、subthread

**Joined Thread（加わったスレッド）**:
メンションの無い発言もエージェントに届くスレッド。DM と流れの型の部屋ではすべてのスレッドが、スレッドの型の部屋ではエージェントがメンションされたか発言したスレッドが当たる。一度加わると、加わったままである。
_Avoid_: sticky thread、subscribed thread、engaged thread

**Conversation Style（会話の型）**:
親の会話ごとに利用者が決める、エージェントがどの受信メッセージで動き、どこで答えるかの型。流れ（`timeline`）とスレッド（`threads`）のいずれかで、DM もチャンネルも、利用者が選ぶまでスレッドである。型を変えても、それまでの会話、Session、会話履歴は残る。
_Avoid_: mode、routing、policy

**Participation（参加）**:
エージェントが会話に加わっていること。チャンネルの側の仕組みで決まり、Slack では bot の招待と退出で決まる。
_Avoid_: membership、wiring、routing

**Access（利用許可）**:
1 つのエージェントと 1 つの親の会話の組について、誰の受信メッセージでエージェントを動かすかを利用者が決めたもの。未許可、利用者のみ、全員のいずれか。DM ではいつも利用者のみ。スレッドは親の会話の利用許可に従う。メンションの無い発言を残す会話では、許されない人の発言も参考として会話履歴に残り、エージェントに見える。ただし、その発言はエージェントを動かさず、その人の指示に従う根拠にもならない。利用許可は、その会話のターンでエージェントが読める範囲も決める。利用者のみの会話（DM を含む）のターンは、bot が参加しているどのチャンネルも、そのチャンネルの利用許可に関わらず読める。全員の会話のターンは、自分のチャンネルの中と、bot が参加している公開チャンネルを読める。非公開チャンネルとグループの DM は、利用者のみの会話のターンからだけ読める。この範囲は、チャットサービスのメッセージ 1 件・スレッド・チャンネルの読み取りのすべてに当たる。会話履歴の検索は、全員の会話のターンからは自分のチャンネルの中だけを引く。DM は、リンクからは読めない。
_Avoid_: permission、allowlist、ACL

**Access Request（利用許可の依頼）**:
未許可の親の会話について、その会話の利用許可を利用者に尋ねるもの。エージェントの bot がチャンネルに加わったときと、未許可の親の会話で bot が最初にメンションされたときに出る。加えた人やメンションした人が誰でも出るが、許可済みの会話と、答えを待つ依頼がある会話には出さない。加わったときの依頼は、会話の場所と加えた人を、メンションの依頼は、元の会話の場所・投稿した人・本文を見せる。利用者だけが、断る、全員にする、利用者のみにするのいずれかで答える。許すと、残していたメンションがあれば受信として流し直し、投稿した人が許されるときだけ、元の会話で答える。これは Access を決める依頼であり、Credential Gateway が外部への要求を尋ねる Approval Request とは別のものである。
_Avoid_: access approval、permission prompt、Approval Request

**Session（セッション）**:
1 つの会話で、1 つのエージェントが文脈を持ち続ける単位。同じエージェントの別の会話とは、文脈も実行の状態も共有しない。
_Avoid_: wiring

**Workspace（作業場所）**:
1 つのエージェントが持ち、そのエージェントが処理するすべての会話で使うファイルの置き場。Session が新しくなっても残る。
_Avoid_: workdir、sandbox、group folder

**Memory（記憶）**:
エージェントが自分で書き、そのエージェントのすべての会話の文脈に入る知識。会話の中でエージェントが書くほか、整理のターンが会話履歴から統合する。作業場所の中に置き、利用者が管理する設定とは別に扱う。
_Avoid_: auto memory、notes、knowledge base

**History（会話履歴）**:
エージェントが加わった会話の、受信メッセージと送信メッセージの本文と、添付ファイルの参照を Kurumi が残したもの。会話の内容の正本である。添付ファイルの中身は含まない。
_Avoid_: archive、log、transcript

**Transcript（会話記録）**:
Session の文脈として Claude Code が書く記録。文脈を続けるための写しで、正本ではない。
_Avoid_: history、log

**Turn（ターン）**:
エージェントが入力を受けてから、処理を終えるまでの 1 回の実行。受信メッセージに答えるターンでは、処理の途中で届いて受け取った受信メッセージもそのターンに含め、受け取ったすべてに答え終えるまで続く。
_Avoid_: run、query

**Skip（見送り）**:
エージェントが受信メッセージを読んだうえで、送信メッセージを返さないと決めること。ターンは正常に終わり、中断や失敗とは別に扱う。DM でも選べる。
_Avoid_: silence、no-reply、ignore

**Maintenance Turn（整理のターン）**:
受信メッセージを持たず、Memory の統合などの整理だけを行うターン。チャットには何も送らず、整理に要る能力だけを持つ。
_Avoid_: background job、cron run

**Schedule（予定）**:
決めた時刻にエージェントを起こす取り決め。会話の中でエージェントに頼むか、管理の CLI で登録し、届け先の会話、依頼の文、利用者に見せる要約、時刻の規則、登録した人を持つ。登録した時点から有効である。登録した後に変えたり止めたりできるのは利用者だけで、登録した人は自分の予定を消すことだけができる。
_Avoid_: cron job、task、routine

**Occurrence（予定の回）**:
1 つの予定の、1 つの予定の時刻。エージェントを起こしたか、起こさなかったならその理由を残す。予定の回がエージェントに渡す依頼は、受信メッセージではなく、登録した人の依頼として扱い、その時点の利用許可で判断する。予定の回には 1 つずつ、受信メッセージとは別のターンで答える。そのターンは承認依頼を出さずに承認が要る要求を断り、途中で届いた受信メッセージを次のターンに回す。
_Avoid_: run、fire、execution

**Wake Check（起こす前の確認）**:
予定の回でエージェントを起こす前に、Connector Sandbox で流す短いスクリプト。予定を登録するときにエージェントが書いて予定に添え、使う Connection を 1 つだけ決める。LLM を使わず、ターンでもない。起こすか見送るかを返し、失敗したら起こさない。外への要求は予定の回のターンと同じく Credential Gateway が判断し、承認依頼は出さない。1 つの予定の回で多くても 1 回だけ流し、始めた後に止まった確認はやり直さない。本文は小さな JSON の状態を 1 つ回をまたいで持て、置き換わるのは確認が成功して状態を返したときだけである。
_Avoid_: precheck、guard、condition、probe

**Schedule Card（予定のカード）**:
予定にかかわる出来事 1 つにつき 1 つの投稿に添える、Host が作る区画。言葉はエージェントが書き、Schedule Summary、状態（予定どおり・一時停止中・完了・取り消し・期限切れ）、規則の言葉（1 回きりは絶対の日時）を、送るたびに DB の今の状態から作る。予定に触れたターンの最後の返事に添えて 1 つの投稿にし、返事が複数の投稿に分かれるなら最後の投稿に付ける。返事をしなかったターンと、ターンの無い登録（CLI）は、カードだけの投稿にする。1 つのターンが複数の予定に触れたら、触れた順に 1 つの投稿へ並べる。予定の状態が変わるたびに、その予定のカードを持つ配達済みの投稿を全部、そこに並ぶカードごと書き直す。時刻は相対の言い方（今日・明日・あと N 分）を使わず、絶対の日時で書く。繰り返しの予定のカードは、書き直すまでに古くなる次の回の時刻を載せず、規則の言葉だけで書く（N 日ごと・N 週ごとと、起点が最初の回を登録より後へ遅らせる毎日・毎週は、日付を「12/8 から」と添える）。予定の番号と cron の式は出さない。利用者は、予定の届け先の会話に出たカードから届け方を変えられ、カードは今の届け先も書く（DM と threads 型の部屋の本流、ほかの会話に出たカードでは出さない）。返事の後に予定が変わると、書き直したカードに「この返事の後に変更されました」と添える。エージェントの発言ではないので、会話履歴には入らない。
_Avoid_: Registration Message、登録メッセージ、confirmation、receipt

**Schedule Summary（予定の要約）**:
エージェントが予定を登録するときに書く、利用者に見せる一行の文。予定のカードに依頼の文の代わりに出す。依頼の文は未来のエージェントに宛てた指示で、内部の言葉が混じるため見せない。登録で必須で、要約の無かった旧い予定には、移行で依頼の最初の行を縮めて入れた。
_Avoid_: title、description、label

**Occurrence Slot（予定の回の枠）**:
予定の回に答えるターンが、同時に動ける数。Kurumi Home ごとに 1 つ決め、全体のターンの数より少なくして、受信メッセージに答えるターンの分を必ず残す。枠が空いていない予定の回は、答えずに待つ。
_Avoid_: concurrency、quota、worker

**Schedule Limits（予定の上限）**:
利用者以外が登録した予定に掛ける、1 人あたりの有効な予定の数と、有効な日数。Agent ごとに決める。止めた予定は数えない。期限を過ぎた予定は終わり、そのことを利用者に知らせる。期限を延ばせるのは利用者だけである。利用者が登録した予定には掛けない。
_Avoid_: quota、TTL、rate limit

**Interrupted Turn（中断されたターン）**:
利用者の停止、Kurumi の停止、エージェントの環境の異常な終わりのいずれかで、エージェントが実行を始めた後、処理を終える前に止まったターン。やり直さず、受信メッセージか予定の回に答えるターンなら止まったことを利用者に知らせる。エージェントが実行を始める前に止まったターンは、これに当たらない。
_Avoid_: failed turn、crashed turn

**Working Indicator（作業中の表示）**:
受信メッセージか予定の回に答えるターンが走っている間、チャットサービスがその会話に出す表示。利用者はここからターンを止められる。ターンが終わるか止まると消える。Slack では agent_view のセッションに当たり、スレッドの根か、本流ではターンを動かした受信メッセージに付く。本流で予定の回に答えるターンには、付ける発言が無いので出ない。
_Avoid_: session、typing indicator、status

**Branch（分岐）**:
親の会話の会話履歴のうち、分岐の時点までを文脈として、スレッドの Session を始めること。分岐の時点は、スレッドの根のメッセージの直前か、エージェントが分岐を決めたターンの終わりである。スレッドの内容は、親の会話へ自動では戻らない。
_Avoid_: fork、split

**Rebuild（組み直し）**:
Session の文脈をそのまま続けられないときに、会話履歴から新しい Session の文脈を作ること。その会話の最後のやり直しより後の分だけを使い、スレッドでは分岐で引き継いだ親の会話の分も使う。止まったターンをもう一度動かすことではない。
_Avoid_: restore、recovery、retry

**Reset（やり直し）**:
1 つの会話の Session を終え、次の受信メッセージから何も引き継がない新しい Session で始めること。それまでの会話履歴は残って参照できるが、組み直しにも分岐にも使わない。その会話のスレッドの Session には触れない。
_Avoid_: clear、new session、restart

**Handoff（引き継ぎ）**:
エージェントが分岐を決めたときに、親の会話のターンからスレッドの最初のターンへ渡す入力。利用者の受信メッセージではない。
_Avoid_: seed、synthetic message

**Approval Request（承認依頼）**:
エージェントの操作が外部サービスへ送る要求を、送ってよいか、ターンの途中で利用者に尋ねるもの。尋ねるのは Credential Gateway だけで、内容を見て答えられるのは利用者だけである。利用者の返事はこの依頼への答えであり、エージェントへの受信メッセージではない。
_Avoid_: permission prompt、confirmation

## メッセージ

**Inbound Message（受信メッセージ）**:
会話からエージェントに届くメッセージ。
_Avoid_: messages_in、input

**Outbound Message（送信メッセージ）**:
エージェントから会話へ返すメッセージ。
_Avoid_: messages_out、reply、output

**Attachment（添付ファイル）**:
受信メッセージか送信メッセージに付くファイル。中身の正本はチャットサービスにあり、Kurumi は会話履歴に名前、種類、チャットサービスで引き直すための参照だけを残す。受信の添付ファイルは、送った人に関わらず、その受信メッセージを受け取ったターンの間、中身までエージェントに見える。エージェントがメッセージ 1 件のリンクを読むと、読める範囲のメッセージの添付ファイルも、そのターンの間、中身まで見える。スレッドやチャンネルをまとめて読んだときは、添付ファイルの参照だけが見える。送信の添付ファイルは、その送信メッセージが届くか、届けるのを諦めるまで、Kurumi が中身を持つ。
_Avoid_: file、media、upload、document

## 境界

**Connection（接続）**:
1 つの外部サービスとの繋がり。利用者が確かめた宛先を持ち、Credential が要るサービスでは、1 つのアカウントの Credential とその付け方も持つ。状態は、使える、再接続が要る、利用者が止めた、のいずれか。Kurumi Home ごとに保管する。
_Avoid_: integration、account、link

**Credential（資格情報）**:
Connection か OAuth Client が持つ、外部サービスに自分を証明するための秘密の値。
_Avoid_: secret、token、key

**OAuth Client（OAuth クライアント）**:
提供元に登録した、Kurumi がその提供元に名乗る身元。複数の Connection が共有でき、Credential を持たない形もある。
_Avoid_: OAuth app、integration

**Route（経路）**:
要求が Connection に届く入口の種類。Connector か CLI のいずれか。宛先は Route ごとに利用者が確かめ、Rule は Route を区別しない。
_Avoid_: path、channel、entry

**Connector（コネクタ）**:
Connection を使って外部サービスを操作する Action を提供するコード。同梱のもの、外から足したもの、利用者が作ったものがあり、どれも Connector Sandbox の中でだけ動く。Claude Code の plugin とは別のものである。
_Avoid_: plugin、integration、adapter

**Action（アクション）**:
エージェントが名前と入力で呼ぶ、Connector が提供する 1 つの操作。外部サービスへの操作は、Action だけを通る。判断の根拠は、呼んだ Action の名前ではなく、実際に送る要求の中身である。Kurumi の中の機能（送信、会話履歴、予定、チャットサービスの読み取り）は Action ではなく、エージェントの道具として Host が持つ。
_Avoid_: tool、function、operation

**Assignment（割り当て）**:
1 つの Agent が 1 つの Connection を使ってよいと利用者が決めたもの。その Agent からの要求を判断する Rule と Default Decision を持つ。
_Avoid_: grant、permission、binding

**Rule（規則）**:
Assignment の中で、要求の形に Decision を結び付けるもの。要求の形は、宛先、method、path で表す。
_Avoid_: policy、ACL、allowlist

**Decision（判断）**:
1 つの要求に対する、許可、承認、拒否のいずれか。複数の Rule が当たったら、拒否、承認、許可の順に厳しいものを採る。
_Avoid_: verdict、permission

**Default Decision（既定の判断）**:
どの Rule にも当たらない要求への Decision。Assignment ごとに利用者が決める。
_Avoid_: fallback、default policy

**Egress Policy（外向き通信の方針）**:
Connection を使わない外への通信を、Agent ごとに絞るか開けるかを利用者が決めたもの。絞ると、モデルの API、CLI の Route で使える Connection の宛先、利用者が足したホストにだけ出られる。
_Avoid_: firewall、network mode

**Credential Gateway（資格情報ゲートウェイ）**:
エージェントと Connector の外への通信をすべて受けるもの。Connection への要求は、Assignment に従って判断し、要れば Approval Request を出し、Credential を付けて送り、記録する。それ以外の通信は、Egress Policy に従って通すか断る。エージェントは Credential を持たず、ほかの Agent の Connection も使えない。
_Avoid_: proxy、vault、OneCLI

**Tool Gate（ツールの関所）**:
エージェントがツールを使う前に、禁止か許可かを決める所。外部サービスへの要求の承認は扱わない。
_Avoid_: permission system、hook

**Agent Sandbox（エージェントの実行環境）**:
Agent の CLI と、モデルが書いたコードが動く、Turn ごとの隔離された環境。Credential を持たず、外への通信はすべて Credential Gateway を通る。
_Avoid_: container、agent container

**Connector Sandbox（コネクタの実行環境）**:
Connector が動く、ネットワークも Credential も持たない隔離された環境。Connector ごとに分ける。外への要求は、すべて Credential Gateway が判断して送る。
_Avoid_: runner、plugin container

## 運用

**Kurumi Home（Kurumi ホーム）**:
1 つの Host として動く置き場所。Connection と OAuth Client の保管、DB、Agent を持ち、Agent を通して Channel と会話の記録を持つ。本番の Release か 1 つの worktree の、どちらか 1 つのコードの系統だけが扱う。1 つの Kurumi Home で同時に動く Host は 1 つだけである。
_Avoid_: data dir、environment、profile、instance

**Release（リリース）**:
main の 1 つの commit から作った、書き換えないコード・依存・Bun のひと組。本番の CLI と Host は、いつも同じ Release で動く。
_Avoid_: deploy、build、version、app worktree
