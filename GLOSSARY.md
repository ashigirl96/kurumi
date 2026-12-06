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

**Workspace（作業場所）**:
エージェントが読み書きするファイルを残す場所。有効な Session を 1 つ持ち、Session をリセットしても残る。コンテナの `/work` に当たる。
_Avoid_: workdir、sandbox、project

**Session（セッション）**:
1 つの Workspace の中で続く、エージェントとの 1 つの会話。Run をまたいで会話の文脈を引き継ぐ。利用者がリセットすると、Workspace は新しい Session に替わり、古い Session の会話は消える。それまでの Run の記録は残る。文脈は Claude Agent SDK の Session が持ち、Kurumi は独自の会話の履歴を持たない。
_Avoid_: conversation、thread、chat、turn

**Run（実行）**:
1 つの Session の中で、1 つのプロンプトを、1 つの Agent Sandbox の中のエージェントが最後まで処理する 1 回。状態は実行中・成功・失敗・中断のいずれかで、中断は利用者が止めたか Host が止まったときである。同じ Session で同時に動く Run は 1 つまでで、中断・失敗した Run を自動で再実行しない。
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
1 つの外部サービスとの繋がり。Credential と、それを送ってよい宛先と付け方を持ち、多くて 1 つの Plugin に対応する。宛先は 1 つの Connection だけに属する。Kurumi Home ごとに保管する。
_Avoid_: integration、account、link

**Credential（資格情報）**:
Connection が持つ、外部サービスに自分を証明するための秘密の値。Kurumi Home に封をして置き、Credential Gateway だけが要求に付ける。
_Avoid_: secret、token、key

**Template（雛形）**:
Connection を足すときに宛先と付け方、対応する Plugin を写す、同梱のデータ。Connection は足した後、雛形と結び付かない。
_Avoid_: candidate、preset

**Credential Gateway（資格情報ゲートウェイ）**:
エージェントの外への通信をすべて受けるもの。Run で名指した Connection の宛先への要求だけを通し、Credential を付けて送る。それ以外の宛先と、プロキシの資格情報を持たない要求は断る。Run ごとに 1 つ作る。
_Avoid_: proxy、vault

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

## 運用

**Kurumi Home（Kurumi ホーム）**:
Host が使う置き場所。Connection の保管、CA、Workspace と Session を持つ。既定は `~/.kurumi` で、`KURUMI_HOME` で変える。
_Avoid_: data dir、environment、profile
