# Kurumi

1 人の利用者のために、エージェントを隔離された環境で動かし、外部サービスへの通信を資格情報ごと Kurumi が受け持つ、個人用のエージェント基盤。

## 実行

**Host（ホスト）**:
利用者の Mac で動く、Kurumi の唯一の実行主体のサーバー。Connection の保管、Run の実行と状態、Credential Gateway と Agent Sandbox を持つ。Run ごとに Credential Gateway、中継、Agent Sandbox を作り、終わったら消す。
_Avoid_: backend、daemon

**Host API（Host の API）**:
CLI と Web が Host を操作し状態を読むための、ただ 1 つの操作の契約。操作の名前・入力・出力・エラーを型で決め、CLI と Web は同じ定義から作ったクライアントで呼ぶ。秘密を応答に入れない。
_Avoid_: backend API、REST API

**CLI（コマンドライン）**:
Host API を呼ぶ端末の入口。引数と標準入出力だけを受け持ち、ドメインの処理も状態も持たない。
_Avoid_: client、tool

**Web（ウェブ画面）**:
Host API を呼ぶ、開発者が Host の状態を見て操作する画面。CLI でできる操作と確認はここでもできる。ドメインの処理も状態も持たない。
_Avoid_: dashboard、frontend、UI

**Session（セッション）**:
エージェントとの 1 つの会話。Run をまたいで会話の文脈を引き継ぎ、ほかの Session の会話は見えない。Session を指定せずに Run を始めると新しい Session ができ、利用者が消すまで残る。消すと、その会話と Run の記録が消える。文脈は Claude Agent SDK の Session が持ち、Kurumi は独自の会話の履歴を持たない。
_Avoid_: conversation、thread、chat、turn

**Run（実行）**:
1 つの Session の中で、1 つのプロンプトを、1 つの Agent Sandbox の中のエージェントが最後まで処理する 1 回。状態は実行中・成功・失敗・中断のいずれかで、中断は利用者が止めたか Host が止まったときである。同じ Session で同時に動く Run は 1 つまでで、異なる Session の Run は並行に動く。中断・失敗した Run を自動で再実行しない。
_Avoid_: turn、job

**Agent（エージェント）**:
Run の中で、Agent Sandbox の Claude Code CLI として動き、プロンプトを処理する主体。Claude Agent SDK はホストに残り、CLI だけがコンテナで動く。
_Avoid_: bot

**Tool Call（ツール呼び出し）**:
Run の中で Agent が Claude Code のツール（Bash・Read など）を 1 回呼んだこと。名前・入力・結果・失敗を、Claude Agent SDK のメッセージから Host が上限付きで記録し、Run と同じ寿命で持つ。Agent が中身を左右できるので、監査の記録には使わない。`codemode exec` も Bash の Tool Call として見える。
_Avoid_: Action、tool use、audit log

**Agent Sandbox（エージェントの実行環境）**:
エージェントの CLI と、モデルが書いたコードが動く、Run ごとの隔離された環境。外へ出る経路の無いネットワークに居て、Credential を持たず、外への通信はすべて中継を経て Credential Gateway を通る。
_Avoid_: container、agent container

## 境界

**Connection（接続）**:
1 つの外部サービスとの繋がり。Credential と、それを送ってよい宛先と付け方を持ち、多くて 1 つの Plugin に対応する。宛先は 1 つの Connection だけに属する。Kurumi Home ごとに保管し、有効か無効かも保管で持つ。足した Connection は有効で、有効な Connection だけを、すべての Session の Run が使う。Run ごとに選ぶことはしない。
_Avoid_: integration、account、link

**Credential（資格情報）**:
Connection が持つ、外部サービスに自分を証明するための秘密の値。Kurumi Home に封をして置き、Credential Gateway だけが要求に付ける。
_Avoid_: secret、token、key

**Template（雛形）**:
Connection を足すときに宛先と付け方、対応する Plugin を写す、同梱のデータ。Connection は足した後、雛形と結び付かない。
_Avoid_: candidate、preset

**Credential Gateway（資格情報ゲートウェイ）**:
エージェントの外への通信をすべて受けるもの。有効な Connection の宛先への要求には、Credential を付けて送る。ほかの宛先へは、Credential を付けずに、中身を見ないまま繋ぐ。method と port では絞らない。Denied Host と、名前を引いた番地に Internal Address を含む宛先と、プロキシの資格情報を持たない要求は断る。Run ごとに 1 つ作る。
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

**Action（アクション）**:
Agent がコードから呼び出せる、名前付きの操作。名前・説明・入力の形・読み書きの別を持つ。
_Avoid_: tool、command、operation

**Plugin（プラグイン）**:
関連する Action をまとめ、Codemode に提供するもの。
_Avoid_: connector、integration、extension

## 指示

**Kurumi Instructions（Kurumi の指示）**:
Kurumi が提供し、Agent が Run の始めに読む指示・rules・Skill。正本は Kurumi のソースにあり、Host が起動のたびに Kurumi Home の写しを置き換える。有効な Connection から Host が作る、Codemode の Action の案内を含む。Agent からは書き換えられず、利用者が Kurumi Home の写しを直しても、Host の次の起動で戻る。
_Avoid_: system prompt、built-in rules、managed instructions

**User Instructions（利用者の指示）**:
`/work` の `CLAUDE.md` と `.claude/`（指示・rules・Skill・サブエージェント・設定）。利用者と Agent が書き、Agent が Run の始めに読み、すべての Session の Run に効く。Kurumi は中身を扱わず、変更を記録しない。`/work` の下の repo が持つ指示は、その repo のものであり、User Instructions に含めない。
_Avoid_: memory、profile、persona、custom instructions

## 運用

**Kurumi Home（Kurumi ホーム）**:
Host が使う置き場所。Connection の保管、CA、Kurumi Instructions の写し、Codemode の設定、すべての Session が `/work` で共有する作業ファイル（User Instructions を含む）、Session を持つ。既定は `~/.kurumi` で、`KURUMI_HOME` で変える。
_Avoid_: data dir、environment、profile
